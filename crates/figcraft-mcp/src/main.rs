//! FigCraft Native Rust Binary — `figcraft relay` and `figcraft mcp` (stdio JSON-RPC 2.0).

use std::{collections::HashSet, sync::Arc};

use clap::{Parser, Subcommand};
use figcraft_bridge::{BridgeClient, BridgeError};
use figcraft_pdf::export_to_file;
use figcraft_relay::{CONTROL_CHANNEL, RELAY_PORT_END, RELAY_PORT_START, RelayState, spawn_relay};
use figcraft_schema::{AccessLevel, HandlerKind, SchemaRegistry};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

#[derive(Parser)]
#[command(name = "figcraft", version = "0.1.0", about = "FigCraft Native Rust MCP Server & Relay")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Run the standalone WebSocket relay server (ports 3055-3060)
    Relay {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = RELAY_PORT_START)]
        port: u16,
    },
    /// Run the MCP stdio server (auto-connects to relay, spawns relay if needed)
    Mcp {
        #[arg(long, default_value = "figcraft")]
        channel: String,
        #[arg(long, default_value = "ws://127.0.0.1:3055")]
        relay_url: String,
    },
}

struct McpState {
    registry: SchemaRegistry,
    access_level: AccessLevel,
    loaded_toolsets: HashSet<String>,
    bridge: BridgeClient,
    host_port: String,
}

impl McpState {
    fn is_tool_enabled(&self, name: &str) -> bool {
        if self.registry.is_tool_blocked(name, self.access_level).is_some() {
            return false;
        }
        if matches!(name, "list_toolsets" | "load_toolset" | "unload_toolset") {
            return true;
        }
        if self.registry.core_tools.contains(name) {
            return true;
        }
        if let Some(spec) = self.registry.tools.get(name) {
            return !spec.deprecated && self.loaded_toolsets.contains(&spec.toolset);
        }
        false
    }

    fn tools_list_json(&self) -> Value {
        let mut list = Vec::new();

        for (name, spec) in &self.registry.tools {
            if spec.deprecated || !self.is_tool_enabled(name) {
                continue;
            }
            list.push(json!({
                "name": spec.name,
                "description": spec.description,
                "inputSchema": spec.input_schema,
            }));
        }

        // Meta tools
        list.push(json!({
            "name": "list_toolsets",
            "description": "List available toolsets and their loaded status.",
            "inputSchema": { "type": "object", "properties": {}, "required": [] }
        }));
        list.push(json!({
            "name": "load_toolset",
            "description": "Load one or more comma-separated toolsets (e.g. \"slides\").",
            "inputSchema": {
                "type": "object",
                "properties": { "names": { "type": "string", "description": "Comma-separated toolset names" } },
                "required": ["names"]
            }
        }));
        list.push(json!({
            "name": "unload_toolset",
            "description": "Unload one or more comma-separated toolsets.",
            "inputSchema": {
                "type": "object",
                "properties": { "names": { "type": "string", "description": "Comma-separated toolset names" } },
                "required": ["names"]
            }
        }));

        json!({ "tools": list })
    }

    async fn call_tool(&mut self, name: &str, args: Value) -> (Value, bool) {
        if let Some(reason) = self.registry.is_tool_blocked(name, self.access_level) {
            return (text_result(&format!("Access denied: {name} is {reason}")), true);
        }

        match name {
            "list_toolsets" => {
                let mut lines = vec![format!("Core tools: {}", self.registry.core_tools.len())];
                for (ts, tools) in &self.registry.toolsets {
                    let status = if self.loaded_toolsets.contains(ts) { "loaded" } else { "not loaded" };
                    let desc = self.registry.toolset_descriptions.get(ts).map(String::as_str).unwrap_or("");
                    lines.push(format!("  {ts} ({} tools) [{status}] — {desc}", tools.len()));
                }
                (text_result(&lines.join("\n")), false)
            }
            "load_toolset" => {
                let names = args["names"].as_str().unwrap_or("");
                let mut loaded = Vec::new();
                for raw in names.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if self.registry.toolsets.contains_key(raw) {
                        self.loaded_toolsets.insert(raw.to_string());
                        loaded.push(raw.to_string());
                    }
                }
                (text_result(&format!("Loaded toolsets: {}", loaded.join(", "))), false)
            }
            "unload_toolset" => {
                let names = args["names"].as_str().unwrap_or("");
                let mut unloaded = Vec::new();
                for raw in names.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if self.loaded_toolsets.remove(raw) {
                        unloaded.push(raw.to_string());
                    }
                }
                (text_result(&format!("Unloaded toolsets: {}", unloaded.join(", "))), false)
            }
            "get_channel" => {
                let ch = self.bridge.current_channel().await;
                (text_result(&json!({ "channel": ch }).to_string()), false)
            }
            "join_channel" => {
                let ch = args["channel"].as_str().unwrap_or("");
                if ch.is_empty() {
                    return (text_result("channel is required"), true);
                }
                match self.bridge.switch_channel(ch).await {
                    Ok(()) => (text_result(&json!({ "ok": true, "channel": ch }).to_string()), false),
                    Err(e) => (text_result(&format!("join_channel failed: {e}")), true),
                }
            }
            "export_to_file" => {
                let node_id = args["nodeId"].as_str().unwrap_or("");
                let filename = args["filename"].as_str();
                let include_skipped = args["includeSkippedSlides"].as_bool().unwrap_or(false);
                match export_to_file(&self.bridge, node_id, filename, include_skipped, None).await {
                    Ok(meta) => (text_result(&serde_json::to_string_pretty(&meta).unwrap_or_default()), false),
                    Err(e) => (text_result(&format!("export_to_file failed: {e}")), true),
                }
            }
            _ => {
                let method = self
                    .registry
                    .tools
                    .get(name)
                    .filter(|s| s.handler != HandlerKind::Custom || s.name == "ping" || s.name == "get_mode")
                    .map(|s| s.bridge_method.clone())
                    .unwrap_or_else(|| name.to_string());

                match self.bridge.request(&method, args.clone(), None).await {
                    Ok(val) => (text_result(&serde_json::to_string_pretty(&val).unwrap_or_default()), false),
                    Err(BridgeError::Remote { ref code, .. }) if code == "NO_PEER" => {
                        if let Some(found) = discover_plugin_channel(&self.host_port).await
                            && self.bridge.switch_channel(&found).await.is_ok()
                        {
                            match self.bridge.request(&method, args, None).await {
                                Ok(val) => return (text_result(&serde_json::to_string_pretty(&val).unwrap_or_default()), false),
                                Err(e2) => return (text_result(&format!("Bridge error calling {name}: {e2}")), true),
                            }
                        }
                        (text_result(&format!("Bridge error calling {name}: no plugin peer connected")), true)
                    }
                    Err(e) => (text_result(&format!("Bridge error calling {name}: {e}")), true),
                }
            }
        }
    }
}

fn text_result(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }] })
}

async fn discover_plugin_channel(host_port: &str) -> Option<String> {
    let mut stream = TcpStream::connect(host_port).await.ok()?;
    let req = format!("GET /channels HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.ok()?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).await.ok()?;
    let body = resp.split("\r\n\r\n").nth(1)?;
    let val: Value = serde_json::from_str(body).ok()?;
    let channels = val.get("channels")?.as_array()?;
    for ch in channels {
        let name = ch.get("channel").and_then(Value::as_str)?;
        if name == CONTROL_CHANNEL {
            continue;
        }
        let has_plugin = ch
            .get("roles")
            .and_then(Value::as_array)
            .is_some_and(|r| r.iter().any(|v| v.as_str() == Some("plugin")));
        if has_plugin {
            return Some(name.to_string());
        }
    }
    None
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    match cli.command {
        Commands::Relay { host, port } => {
            let state = RelayState::new(50, false);
            for p in port..=RELAY_PORT_END {
                if let Ok((addr, handle)) = spawn_relay(&host, p, Arc::clone(&state)).await {
                    eprintln!("[FigCraft Rust relay] listening on ws://{addr}");
                    let _ = handle.await;
                    return;
                }
            }
            eprintln!("[FigCraft Rust relay] failed to bind ports {port}..={RELAY_PORT_END}");
            std::process::exit(1);
        }
        Commands::Mcp { channel, relay_url } => {
            let registry = SchemaRegistry::load_embedded().expect("embedded schema must parse");
            let host_port = relay_url
                .strip_prefix("ws://")
                .unwrap_or("127.0.0.1:3055")
                .split('/')
                .next()
                .unwrap_or("127.0.0.1:3055");

            let target_channel = if channel == "figcraft" {
                discover_plugin_channel(host_port).await.unwrap_or(channel)
            } else {
                channel
            };

            let bridge = BridgeClient::new(target_channel);
            if bridge.connect(&relay_url).await.is_err() {
                // Spawn local relay if none is listening yet
                let state = RelayState::new(50, false);
                if let Ok((addr, _handle)) = spawn_relay("127.0.0.1", RELAY_PORT_START, state).await {
                    let _ = bridge.connect(&format!("ws://{addr}")).await;
                }
            }

            let mut state = McpState {
                registry,
                access_level: AccessLevel::from_env(),
                loaded_toolsets: HashSet::new(),
                bridge,
                host_port: host_port.to_string(),
            };

            let stdin = BufReader::new(tokio::io::stdin());
            let mut stdout = tokio::io::stdout();
            let mut lines = stdin.lines();

            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(req) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let id = req.get("id").cloned();
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");

                let resp = match method {
                    "initialize" => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "protocolVersion": "2024-11-05",
                            "capabilities": { "tools": { "listChanged": true } },
                            "serverInfo": { "name": "figcraft-rust", "version": "0.1.0" }
                        }
                    })),
                    "notifications/initialized" => None,
                    "tools/list" => Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": state.tools_list_json()
                    })),
                    "tools/call" => {
                        let tool_name = req.pointer("/params/name").and_then(Value::as_str).unwrap_or("");
                        let args = req.pointer("/params/arguments").cloned().unwrap_or_else(|| json!({}));
                        let (res, is_error) = state.call_tool(tool_name, args).await;
                        let mut out = res;
                        if is_error {
                            out["isError"] = json!(true);
                        }
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": out
                        }))
                    }
                    _ => id.map(|req_id| {
                        json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32601, "message": format!("Method not found: {method}") }
                        })
                    }),
                };

                if let Some(payload) = resp {
                    let s = serde_json::to_string(&payload).unwrap_or_default();
                    let _ = stdout.write_all(s.as_bytes()).await;
                    let _ = stdout.write_all(b"\n").await;
                    let _ = stdout.flush().await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_state_loads_slides_toolset_and_respects_access_level() {
        let mut state = McpState {
            registry: SchemaRegistry::load_embedded().unwrap(),
            access_level: AccessLevel::Read,
            loaded_toolsets: HashSet::from(["slides".to_string()]),
            bridge: BridgeClient::new("figcraft"),
            host_port: "127.0.0.1:3055".to_string(),
        };

        assert!(state.is_tool_enabled("get_canvas_grid"));
        assert!(!state.is_tool_enabled("create_slide"));
        assert!(!state.is_tool_enabled("export_to_file"));

        state.access_level = AccessLevel::Create;
        assert!(state.is_tool_enabled("create_slide"));
        assert!(state.is_tool_enabled("export_to_file"));
    }
}

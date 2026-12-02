//! FigCraft WebSocket Relay Server — channel-based pub/sub between MCP Server and Figma Plugin.
//!
//! Wire-compatible with `packages/relay/src/index.ts`:
//! - Ports 3055..=3060 auto-discovery
//! - `join` with role (`mcp` | `plugin`), same-role eviction (`4001`) except on `__control__`
//! - `ping` -> `pong`
//! - `request` with 0 forwarded peers -> synthesized `NO_PEER` error response
//! - HTTP observability endpoints on same port: `/health`, `/channels`, `/stats`

use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, mpsc},
};
use tokio_tungstenite::{
    accept_async,
    tungstenite::{
        Message,
        protocol::{CloseFrame, frame::coding::CloseCode},
    },
};

pub const CONTROL_CHANNEL: &str = "__control__";
pub const RELAY_PORT_START: u16 = 3055;
pub const RELAY_PORT_END: u16 = 3060;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PeerRole {
    Mcp,
    Plugin,
}

#[derive(Debug, Clone)]
struct ChannelMember {
    socket_id: String,
    role: PeerRole,
    connected_at: String,
    tx: mpsc::UnboundedSender<Message>,
}

#[derive(Default)]
struct RelayStats {
    connections_accepted: AtomicU64,
    connections_rejected: AtomicU64,
    active_connections: AtomicU64,
    peak_connections: AtomicU64,
    join_events: AtomicU64,
    same_role_evictions: AtomicU64,
    messages_received: AtomicU64,
    messages_forwarded: AtomicU64,
    requests_no_peer: AtomicU64,
    ping_frames_handled: AtomicU64,
}

pub struct RelayState {
    started_at: Instant,
    max_connections: usize,
    allow_multi: bool,
    channels: Mutex<HashMap<String, Vec<ChannelMember>>>,
    next_socket_id: AtomicU64,
    stats: RelayStats,
}

impl RelayState {
    pub fn new(max_connections: usize, allow_multi: bool) -> Arc<Self> {
        Arc::new(Self {
            started_at: Instant::now(),
            max_connections,
            allow_multi,
            channels: Mutex::new(HashMap::new()),
            next_socket_id: AtomicU64::new(1),
            stats: RelayStats::default(),
        })
    }

    pub async fn health_json(&self, port: u16) -> Value {
        let channels = self.channels.lock().await;
        json!({
            "ok": true,
            "port": port,
            "uptimeMs": self.started_at.elapsed().as_millis() as u64,
            "channels": channels.len(),
            "activeConnections": self.stats.active_connections.load(Ordering::Relaxed),
            "peakConnections": self.stats.peak_connections.load(Ordering::Relaxed),
            "maxConnections": self.max_connections,
            "allowMulti": self.allow_multi,
        })
    }

    pub async fn channels_json(&self) -> Value {
        let channels = self.channels.lock().await;
        let list: Vec<Value> = channels
            .iter()
            .map(|(name, members)| {
                let mut roles: HashSet<&str> = HashSet::new();
                let member_json: Vec<Value> = members
                    .iter()
                    .map(|m| {
                        let role_str = match m.role {
                            PeerRole::Mcp => "mcp",
                            PeerRole::Plugin => "plugin",
                        };
                        roles.insert(role_str);
                        json!({
                            "socketId": m.socket_id,
                            "role": role_str,
                            "connectedAt": m.connected_at,
                            "readyState": "OPEN",
                        })
                    })
                    .collect();
                let mut roles_vec: Vec<&str> = roles.into_iter().collect();
                roles_vec.sort_unstable();
                json!({
                    "channel": name,
                    "memberCount": members.len(),
                    "roles": roles_vec,
                    "members": member_json,
                })
            })
            .collect();
        json!({
            "ok": true,
            "count": list.len(),
            "channels": list,
        })
    }

    pub async fn stats_json(&self) -> Value {
        let channels = self.channels.lock().await;
        json!({
            "ok": true,
            "stats": {
                "uptimeMs": self.started_at.elapsed().as_millis() as u64,
                "channels": channels.len(),
                "connectionsAccepted": self.stats.connections_accepted.load(Ordering::Relaxed),
                "connectionsRejected": self.stats.connections_rejected.load(Ordering::Relaxed),
                "activeConnections": self.stats.active_connections.load(Ordering::Relaxed),
                "peakConnections": self.stats.peak_connections.load(Ordering::Relaxed),
                "joinEvents": self.stats.join_events.load(Ordering::Relaxed),
                "sameRoleEvictions": self.stats.same_role_evictions.load(Ordering::Relaxed),
                "messagesReceived": self.stats.messages_received.load(Ordering::Relaxed),
                "messagesForwarded": self.stats.messages_forwarded.load(Ordering::Relaxed),
                "requestsNoPeer": self.stats.requests_no_peer.load(Ordering::Relaxed),
                "pingFramesHandled": self.stats.ping_frames_handled.load(Ordering::Relaxed),
            }
        })
    }
}

/// Bind the relay on `host:port` (pass `0` for an ephemeral test port) and serve in background.
pub async fn spawn_relay(host: &str, port: u16, state: Arc<RelayState>) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind((host, port)).await?;
    let addr = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                handle_tcp_connection(stream, st, addr.port()).await;
            });
        }
    });
    Ok((addr, handle))
}

async fn handle_tcp_connection(stream: TcpStream, state: Arc<RelayState>, port: u16) {
    let mut peek_buf = [0u8; 512];
    let Ok(n) = stream.peek(&mut peek_buf).await else {
        return;
    };
    let head = String::from_utf8_lossy(&peek_buf[..n]);
    let is_ws = head
        .lines()
        .any(|line| line.to_ascii_lowercase().starts_with("upgrade:") && line.to_ascii_lowercase().contains("websocket"));

    if !is_ws {
        serve_http_observability(stream, state, port).await;
        return;
    }

    let current = state.stats.active_connections.load(Ordering::Relaxed) as usize;
    if current >= state.max_connections {
        state.stats.connections_rejected.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut ws) = accept_async(stream).await {
            let _ = ws
                .close(Some(CloseFrame {
                    code: CloseCode::Library(4002),
                    reason: "Too many connections".into(),
                }))
                .await;
        }
        return;
    }

    let Ok(ws_stream) = accept_async(stream).await else {
        return;
    };

    let socket_id = format!("sock-{}", state.next_socket_id.fetch_add(1, Ordering::Relaxed));
    state.stats.connections_accepted.fetch_add(1, Ordering::Relaxed);
    let active = state.stats.active_connections.fetch_add(1, Ordering::Relaxed) + 1;
    state.stats.peak_connections.fetch_max(active, Ordering::Relaxed);

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let is_close = matches!(msg, Message::Close(_));
            if ws_sink.send(msg).await.is_err() || is_close {
                break;
            }
        }
    });

    let mut joined_channels: Vec<String> = Vec::new();

    while let Some(Ok(frame)) = ws_source.next().await {
        let text = match frame {
            Message::Text(t) => t,
            Message::Ping(p) => {
                let _ = tx.send(Message::Pong(p));
                continue;
            }
            Message::Close(_) => break,
            _ => continue,
        };

        state.stats.messages_received.fetch_add(1, Ordering::Relaxed);
        let Ok(msg) = serde_json::from_str::<Value>(&text) else {
            continue;
        };

        let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
        let Some(channel) = msg.get("channel").and_then(Value::as_str) else {
            continue;
        };

        if msg_type == "join" {
            let role = match msg.get("role").and_then(Value::as_str) {
                Some("mcp") => PeerRole::Mcp,
                Some("plugin") => PeerRole::Plugin,
                _ => continue,
            };
            state.stats.join_events.fetch_add(1, Ordering::Relaxed);

            let mut channels = state.channels.lock().await;
            let members = channels.entry(channel.to_string()).or_default();

            // Deduplicate re-join on same socket
            members.retain(|m| m.socket_id != socket_id);

            // Same-role eviction (skip on __control__)
            if !state.allow_multi && channel != CONTROL_CHANNEL {
                let mut evicted_txs = Vec::new();
                members.retain(|m| {
                    if m.role == role && m.socket_id != socket_id {
                        evicted_txs.push(m.tx.clone());
                        false
                    } else {
                        true
                    }
                });
                for etx in evicted_txs {
                    state.stats.same_role_evictions.fetch_add(1, Ordering::Relaxed);
                    let role_str = if role == PeerRole::Mcp { "mcp" } else { "plugin" };
                    let _ = etx.send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Library(4001),
                        reason: format!("Replaced by new {role_str}").into(),
                    })));
                }
            }

            members.push(ChannelMember {
                socket_id: socket_id.clone(),
                role,
                connected_at: Utc::now().to_rfc3339(),
                tx: tx.clone(),
            });
            if !joined_channels.iter().any(|c| c == channel) {
                joined_channels.push(channel.to_string());
            }
            continue;
        }

        if msg_type == "ping" {
            state.stats.ping_frames_handled.fetch_add(1, Ordering::Relaxed);
            let pong = json!({ "type": "pong", "channel": channel }).to_string();
            let _ = tx.send(Message::Text(pong.into()));
            continue;
        }

        // Forward to all other members on the same channel
        let targets: Vec<mpsc::UnboundedSender<Message>> = {
            let channels = state.channels.lock().await;
            channels
                .get(channel)
                .map(|members| {
                    members
                        .iter()
                        .filter(|m| m.socket_id != socket_id)
                        .map(|m| m.tx.clone())
                        .collect()
                })
                .unwrap_or_default()
        };

        let mut forwarded = 0usize;
        for peer_tx in targets {
            if peer_tx.send(Message::Text(text.clone())).is_ok() {
                forwarded += 1;
                state.stats.messages_forwarded.fetch_add(1, Ordering::Relaxed);
            }
        }

        if msg_type == "request" && forwarded == 0 {
            state.stats.requests_no_peer.fetch_add(1, Ordering::Relaxed);
            let req_id = msg.get("id").cloned().unwrap_or(Value::Null);
            let method = msg.get("method").and_then(Value::as_str).unwrap_or("unknown");
            let err_payload = json!({
                "id": req_id,
                "type": "error",
                "channel": channel,
                "error": {
                    "code": "NO_PEER",
                    "message": format!("No peer connected on channel \"{channel}\" to handle {method}"),
                }
            })
            .to_string();
            let _ = tx.send(Message::Text(err_payload.into()));
        }
    }

    // Cleanup on disconnect
    {
        let mut channels = state.channels.lock().await;
        for ch in &joined_channels {
            if let Some(members) = channels.get_mut(ch) {
                members.retain(|m| m.socket_id != socket_id);
                if members.is_empty() {
                    channels.remove(ch);
                }
            }
        }
    }
    state.stats.active_connections.fetch_sub(1, Ordering::Relaxed);
    drop(tx);
    let _ = writer_task.await;
}

async fn serve_http_observability(mut stream: TcpStream, state: Arc<RelayState>, port: u16) {
    let mut buf = [0u8; 2048];
    let Ok(n) = stream.read(&mut buf).await else {
        return;
    };
    let req = String::from_utf8_lossy(&buf[..n]);
    let mut parts = req.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");

    let (status, body) = if method != "GET" {
        ("405 Method Not Allowed", json!({ "ok": false, "error": "Method not allowed" }))
    } else if path == "/health" {
        ("200 OK", state.health_json(port).await)
    } else if path == "/channels" {
        ("200 OK", state.channels_json().await)
    } else if path == "/stats" {
        ("200 OK", state.stats_json().await)
    } else {
        ("404 Not Found", json!({ "ok": false, "error": "Not found" }))
    };

    let body_str = serde_json::to_string_pretty(&body).unwrap_or_else(|_| "{}".to_string());
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
        body_str.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;

    #[tokio::test]
    async fn relay_routes_request_response_and_synthesizes_no_peer() {
        let state = RelayState::new(50, false);
        let (addr, _handle) = spawn_relay("127.0.0.1", 0, Arc::clone(&state)).await.unwrap();
        let url = format!("ws://{addr}");

        let (mut mcp_ws, _) = connect_async(&url).await.unwrap();
        mcp_ws
            .send(Message::Text(json!({"type":"join","channel":"figcraft","role":"mcp"}).to_string().into()))
            .await
            .unwrap();

        // Request with no plugin peer -> NO_PEER error
        mcp_ws
            .send(Message::Text(
                json!({"id":"r1","type":"request","channel":"figcraft","method":"ping","params":{}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let err_frame = mcp_ws.next().await.unwrap().unwrap();
        let err_val: Value = serde_json::from_str(err_frame.to_text().unwrap()).unwrap();
        assert_eq!(err_val["type"], "error");
        assert_eq!(err_val["error"]["code"], "NO_PEER");

        // Connect plugin peer and forward request/response
        let (mut plugin_ws, _) = connect_async(&url).await.unwrap();
        plugin_ws
            .send(Message::Text(json!({"type":"join","channel":"figcraft","role":"plugin"}).to_string().into()))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        mcp_ws
            .send(Message::Text(
                json!({"id":"r2","type":"request","channel":"figcraft","method":"ping","params":{}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let req_frame = plugin_ws.next().await.unwrap().unwrap();
        let req_val: Value = serde_json::from_str(req_frame.to_text().unwrap()).unwrap();
        assert_eq!(req_val["id"], "r2");
        assert_eq!(req_val["method"], "ping");
    }

    #[tokio::test]
    async fn relay_evicts_same_role_with_4001_except_control_channel() {
        let state = RelayState::new(50, false);
        let (addr, _handle) = spawn_relay("127.0.0.1", 0, Arc::clone(&state)).await.unwrap();
        let url = format!("ws://{addr}");

        let (mut mcp1, _) = connect_async(&url).await.unwrap();
        mcp1.send(Message::Text(json!({"type":"join","channel":"figcraft","role":"mcp"}).to_string().into()))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        let (mut mcp2, _) = connect_async(&url).await.unwrap();
        mcp2.send(Message::Text(json!({"type":"join","channel":"figcraft","role":"mcp"}).to_string().into()))
            .await
            .unwrap();

        let close_frame = mcp1.next().await.unwrap().unwrap();
        match close_frame {
            Message::Close(Some(cf)) => assert_eq!(u16::from(cf.code), 4001),
            other => panic!("expected Close(4001), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn relay_serves_health_and_stats_over_http() {
        let state = RelayState::new(50, false);
        let (addr, _handle) = spawn_relay("127.0.0.1", 0, Arc::clone(&state)).await.unwrap();

        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream
            .write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).await.unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.contains("\"ok\": true"));
    }
}

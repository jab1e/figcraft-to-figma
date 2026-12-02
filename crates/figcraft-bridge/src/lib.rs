//! FigCraft WebSocket Bridge Client + 50,000-character response-size-guard.

use std::{collections::HashMap, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

pub const MAX_RESPONSE_CHARS: usize = 50_000;
pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("Not connected to FigCraft relay")]
    NotConnected,
    #[error("WebSocket error: {0}")]
    WebSocket(String),
    #[error("Request timed out after {0}ms: {1}")]
    Timeout(u64, String),
    #[error("Plugin error [{code}]: {message}")]
    Remote { code: String, message: String },
    #[error("Bridge channel closed")]
    Closed,
}

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, BridgeError>>>>>;

#[derive(Clone)]
pub struct BridgeClient {
    channel: Arc<Mutex<String>>,
    outbound_tx: Arc<Mutex<Option<mpsc::UnboundedSender<String>>>>,
    pending: PendingMap,
}

impl BridgeClient {
    pub fn new(channel: impl Into<String>) -> Self {
        Self {
            channel: Arc::new(Mutex::new(channel.into())),
            outbound_tx: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn current_channel(&self) -> String {
        self.channel.lock().await.clone()
    }

    pub async fn switch_channel(&self, new_channel: impl Into<String>) -> Result<(), BridgeError> {
        let ch = new_channel.into();
        let tx = {
            let guard = self.outbound_tx.lock().await;
            guard.clone().ok_or(BridgeError::NotConnected)?
        };
        let join_msg = json!({
            "type": "join",
            "channel": ch,
            "role": "mcp",
        })
        .to_string();
        tx.send(join_msg).map_err(|_| BridgeError::Closed)?;
        *self.channel.lock().await = ch;
        Ok(())
    }

    pub async fn connect(&self, relay_url: &str) -> Result<(), BridgeError> {
        let (ws_stream, _) = connect_async(relay_url)
            .await
            .map_err(|e| BridgeError::WebSocket(e.to_string()))?;

        let (mut ws_sink, mut ws_source) = ws_stream.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();

        let ch = self.channel.lock().await.clone();
        let join_msg = json!({
            "type": "join",
            "channel": ch,
            "role": "mcp",
        })
        .to_string();
        tx.send(join_msg).map_err(|_| BridgeError::Closed)?;

        *self.outbound_tx.lock().await = Some(tx);

        let pending_read = Arc::clone(&self.pending);
        let outbound_clear = Arc::clone(&self.outbound_tx);

        tokio::spawn(async move {
            while let Some(txt) = rx.recv().await {
                if ws_sink.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
        });

        tokio::spawn(async move {
            while let Some(Ok(frame)) = ws_source.next().await {
                let Message::Text(text) = frame else { continue };
                let Ok(msg) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
                let Some(id) = msg.get("id").and_then(Value::as_str) else {
                    continue;
                };

                if msg_type == "response" {
                    if let Some(tx) = pending_read.lock().await.remove(id) {
                        let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                    }
                } else if msg_type == "error"
                    && let Some(tx) = pending_read.lock().await.remove(id)
                {
                    let code = msg
                        .pointer("/error/code")
                        .and_then(Value::as_str)
                        .unwrap_or("REMOTE_ERROR")
                        .to_string();
                    let message = msg
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Unknown plugin error")
                        .to_string();
                    let _ = tx.send(Err(BridgeError::Remote { code, message }));
                }
            }
            *outbound_clear.lock().await = None;
            let mut map = pending_read.lock().await;
            for (_, waiter) in map.drain() {
                let _ = waiter.send(Err(BridgeError::Closed));
            }
        });

        Ok(())
    }

    pub async fn is_connected(&self) -> bool {
        self.outbound_tx.lock().await.is_some()
    }

    pub async fn request(&self, method: &str, params: Value, timeout_ms: Option<u64>) -> Result<Value, BridgeError> {
        let tx = {
            let guard = self.outbound_tx.lock().await;
            guard.clone().ok_or(BridgeError::NotConnected)?
        };

        let req_id = Uuid::new_v4().to_string();
        let (resp_tx, resp_rx) = oneshot::channel();
        self.pending.lock().await.insert(req_id.clone(), resp_tx);

        let ch = self.channel.lock().await.clone();
        let payload = json!({
            "id": req_id,
            "type": "request",
            "channel": ch,
            "method": method,
            "params": params,
        })
        .to_string();

        if tx.send(payload).is_err() {
            self.pending.lock().await.remove(&req_id);
            return Err(BridgeError::Closed);
        }

        let timeout = timeout_ms.unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS);
        match tokio::time::timeout(Duration::from_millis(timeout), resp_rx).await {
            Ok(Ok(Ok(val))) => Ok(guard_response_size(val, method)),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err(BridgeError::Closed),
            Err(_) => {
                self.pending.lock().await.remove(&req_id);
                Err(BridgeError::Timeout(timeout, method.to_string()))
            }
        }
    }
}

/// Global 50,000-character response-size guard matching `response-size.ts`.
pub fn guard_response_size(value: Value, method: &str) -> Value {
    let serialized = serde_json::to_string(&value).unwrap_or_default();
    if serialized.len() <= MAX_RESPONSE_CHARS {
        return value;
    }

    let size_kb = serialized.len().div_ceil(1024);
    let limit_kb = MAX_RESPONSE_CHARS / 1024;
    json!({
        "_error": "response_too_large",
        "_sizeKB": size_kb,
        "_limitKB": limit_kb,
        "method": method,
        "warning": format!("Response is {size_kb}KB, exceeding the {limit_kb}KB limit. The data was truncated to prevent context overflow."),
        "hints": [
            "Use maxDepth=1 or maxDepth=2 to limit tree depth",
            "Use detail=\"summary\" for tree browsing, detail=\"standard\" for inspection",
            "Use nodes(method: \"get\") on specific nodes instead of fetching the full tree",
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use figcraft_relay::{RelayState, spawn_relay};
    use tokio_tungstenite::connect_async;

    #[test]
    fn response_size_guard_passes_small_and_blocks_oversized_payloads() {
        let small = json!({ "ok": true, "id": "1:2" });
        assert_eq!(guard_response_size(small.clone(), "ping"), small);

        let oversized = json!({ "data": "x".repeat(60_000) });
        let guarded = guard_response_size(oversized, "export_image");
        assert_eq!(guarded["_error"], "response_too_large");
        assert_eq!(guarded["method"], "export_image");
    }

    #[tokio::test]
    async fn bridge_roundtrips_request_through_relay() {
        let state = RelayState::new(50, false);
        let (addr, _) = spawn_relay("127.0.0.1", 0, state).await.unwrap();
        let url = format!("ws://{addr}");

        // Fake plugin peer
        let (mut plugin_ws, _) = connect_async(&url).await.unwrap();
        plugin_ws
            .send(Message::Text(json!({"type":"join","channel":"figcraft","role":"plugin"}).to_string().into()))
            .await
            .unwrap();
        tokio::spawn(async move {
            while let Some(Ok(Message::Text(t))) = plugin_ws.next().await {
                let req: Value = serde_json::from_str(&t).unwrap();
                if req["type"] == "request" {
                    let resp = json!({
                        "id": req["id"],
                        "type": "response",
                        "channel": "figcraft",
                        "result": { "connected": true, "echo": req["method"] }
                    });
                    let _ = plugin_ws.send(Message::Text(resp.to_string().into())).await;
                }
            }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let bridge = BridgeClient::new("figcraft");
        bridge.connect(&url).await.unwrap();
        let res = bridge.request("ping", json!({}), None).await.unwrap();
        assert_eq!(res["connected"], true);
        assert_eq!(res["echo"], "ping");
    }
}

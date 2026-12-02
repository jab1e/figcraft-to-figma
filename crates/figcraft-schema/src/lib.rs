//! FigCraft Schema Parser — single source of truth from `schema/tools.yaml` + `schema/tools/*.yaml`.

use std::collections::{BTreeMap, BTreeSet};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

pub const EMBEDDED_MAIN_SCHEMA: &str = include_str!("../../../schema/tools.yaml");
pub const EMBEDDED_SLIDES_SCHEMA: &str = include_str!("../../../schema/tools/slides.yaml");

#[derive(Debug, Error)]
pub enum SchemaError {
    #[error("YAML parse error: {0}")]
    Yaml(#[from] serde_yaml::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessLevel {
    Read,
    Create,
    Edit,
}

impl AccessLevel {
    pub fn from_env() -> Self {
        if let Ok(ro) = std::env::var("FIGCRAFT_READ_ONLY")
            && (ro == "true" || ro == "1")
        {
            return Self::Read;
        }
        match std::env::var("FIGCRAFT_ACCESS")
            .unwrap_or_else(|_| "edit".to_string())
            .to_ascii_lowercase()
            .as_str()
        {
            "read" => Self::Read,
            "create" => Self::Create,
            _ => Self::Edit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandlerKind {
    Bridge,
    Custom,
    Endpoint,
}

#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub toolset: String,
    pub write: bool,
    pub access: Option<AccessLevel>,
    pub handler: HandlerKind,
    pub bridge_method: String,
    pub deprecated: bool,
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct SchemaRegistry {
    pub tools: BTreeMap<String, ToolSpec>,
    pub core_tools: BTreeSet<String>,
    pub toolsets: BTreeMap<String, Vec<String>>,
    pub toolset_descriptions: BTreeMap<String, String>,
    pub toolset_quickstart: BTreeMap<String, String>,
    pub write_tools: BTreeSet<String>,
    pub create_tools: BTreeSet<String>,
    pub edit_tools: BTreeSet<String>,
}

/// `serde_yaml` 0.9 rejects duplicate `<<:` merge keys in the same mapping (e.g., `create_frame.params`
/// has `<<: [*shape_fill, *shape_stroke]` followed by `<<: *shape_appearance`).
/// Combine consecutive/sibling `<<:` lines at the same indentation into a single `<<: [...]` line.
fn normalize_duplicate_merges(src: &str) -> String {
    let lines: Vec<&str> = src.lines().collect();
    let mut out: Vec<String> = lines.iter().map(|s| (*s).to_string()).collect();

    // Track the first `<<:` line index for each indentation level within the current mapping.
    let mut active_merge_idx: BTreeMap<usize, usize> = BTreeMap::new();
    let mut active_merge_aliases: BTreeMap<usize, Vec<String>> = BTreeMap::new();

    let extract_aliases = |rhs: &str| -> Vec<String> {
        let trimmed = rhs.trim().trim_start_matches('[').trim_end_matches(']');
        trimmed
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    };

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        // Any non-comment line at `indent` closes deeper mapping scopes (> indent)
        active_merge_idx.retain(|&k, _| k <= indent);
        active_merge_aliases.retain(|&k, _| k <= indent);

        // A sequence item `- ...` at `indent` starts a new mapping inside the list
        if trimmed.starts_with("- ") || trimmed == "-" {
            active_merge_idx.retain(|&k, _| k < indent);
            active_merge_aliases.retain(|&k, _| k < indent);
        }

        if let Some(rest) = trimmed.strip_prefix("<<:") {
            let aliases = extract_aliases(rest);
            if let Some(&first_idx) = active_merge_idx.get(&indent) {
                if let Some(list) = active_merge_aliases.get_mut(&indent) {
                    list.extend(aliases);
                }
                // Blank out the duplicate `<<:` line
                out[idx].clear();
                let spaces = " ".repeat(indent);
                let joined = active_merge_aliases[&indent].join(", ");
                out[first_idx] = format!("{spaces}<<: [{joined}]");
            } else {
                active_merge_idx.insert(indent, idx);
                active_merge_aliases.insert(indent, aliases);
            }
        }
    }

    out.join("\n")
}

impl SchemaRegistry {
    pub fn load_embedded() -> Result<Self, SchemaError> {
        Self::from_yaml_sources(&[EMBEDDED_MAIN_SCHEMA, EMBEDDED_SLIDES_SCHEMA])
    }

    pub fn from_yaml_sources(sources: &[&str]) -> Result<Self, SchemaError> {
        let mut merged_map = serde_yaml::Mapping::new();
        for src in sources {
            let normalized = normalize_duplicate_merges(src);
            let mut val: serde_yaml::Value = serde_yaml::from_str(&normalized)?;
            val.apply_merge()?;
            if let serde_yaml::Value::Mapping(m) = val {
                for (k, v) in m {
                    merged_map.insert(k, v);
                }
            }
        }

        let mut registry = Self {
            tools: BTreeMap::new(),
            core_tools: BTreeSet::new(),
            toolsets: BTreeMap::new(),
            toolset_descriptions: BTreeMap::new(),
            toolset_quickstart: BTreeMap::new(),
            write_tools: BTreeSet::new(),
            create_tools: BTreeSet::new(),
            edit_tools: BTreeSet::new(),
        };

        for (k, v) in &merged_map {
            let Some(key) = k.as_str() else { continue };
            if key == "_toolset_descriptions" {
                if let Some(m) = v.as_mapping() {
                    for (tk, tv) in m {
                        if let (Some(ts), Some(desc)) = (tk.as_str(), tv.as_str()) {
                            registry.toolset_descriptions.insert(ts.to_string(), desc.to_string());
                        }
                    }
                }
                continue;
            }
            if key == "_toolset_quickstart" {
                if let Some(m) = v.as_mapping() {
                    for (tk, tv) in m {
                        if let (Some(ts), Some(qs)) = (tk.as_str(), tv.as_str()) {
                            registry.toolset_quickstart.insert(ts.to_string(), qs.to_string());
                        }
                    }
                }
                continue;
            }
            if key.starts_with('_') {
                continue;
            }

            let Some(m) = v.as_mapping() else { continue };
            let handler_str = m.get("handler").and_then(|x| x.as_str()).unwrap_or("bridge");
            let handler = match handler_str {
                "custom" => HandlerKind::Custom,
                "endpoint" => HandlerKind::Endpoint,
                _ => HandlerKind::Bridge,
            };
            let toolset = m.get("toolset").and_then(|x| x.as_str()).unwrap_or("core").to_string();
            let description = m.get("description").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let write = m.get("write").and_then(|x| x.as_bool()).unwrap_or(false);
            let deprecated = m.get("deprecated").and_then(|x| x.as_bool()).unwrap_or(false);
            let bridge_method = m
                .get("bridgeMethod")
                .and_then(|x| x.as_str())
                .unwrap_or(key)
                .to_string();

            let access = if write {
                match m.get("access").and_then(|x| x.as_str()) {
                    Some("create") => Some(AccessLevel::Create),
                    _ => Some(AccessLevel::Edit),
                }
            } else {
                None
            };

            let input_schema = build_json_schema(m.get("params"));

            if !deprecated {
                if toolset == "core" {
                    registry.core_tools.insert(key.to_string());
                } else {
                    registry
                        .toolsets
                        .entry(toolset.clone())
                        .or_default()
                        .push(key.to_string());
                }
            }

            if write {
                registry.write_tools.insert(key.to_string());
                match access {
                    Some(AccessLevel::Create) => {
                        registry.create_tools.insert(key.to_string());
                    }
                    _ => {
                        registry.edit_tools.insert(key.to_string());
                    }
                }
            }

            registry.tools.insert(
                key.to_string(),
                ToolSpec {
                    name: key.to_string(),
                    description,
                    toolset,
                    write,
                    access,
                    handler,
                    bridge_method,
                    deprecated,
                    input_schema,
                },
            );
        }

        Ok(registry)
    }

    pub fn is_tool_blocked(&self, tool_name: &str, level: AccessLevel) -> Option<String> {
        match level {
            AccessLevel::Edit => None,
            AccessLevel::Create => {
                if self.edit_tools.contains(tool_name) {
                    Some("blocked by FIGCRAFT_ACCESS=create (edit-level tool)".to_string())
                } else {
                    None
                }
            }
            AccessLevel::Read => {
                if self.write_tools.contains(tool_name) {
                    Some("blocked by FIGCRAFT_ACCESS=read (write tool)".to_string())
                } else {
                    None
                }
            }
        }
    }
}

fn build_json_schema(params: Option<&serde_yaml::Value>) -> Value {
    let mut props = serde_json::Map::new();
    let mut required = Vec::new();

    if let Some(serde_yaml::Value::Mapping(m)) = params {
        for (pk, pv) in m {
            let Some(param_name) = pk.as_str() else { continue };
            let Some(pm) = pv.as_mapping() else { continue };

            let ptype = pm.get("type").and_then(|x| x.as_str()).unwrap_or("string");
            let desc = pm.get("description").and_then(|x| x.as_str()).unwrap_or("");
            let is_req = pm.get("required").and_then(|x| x.as_bool()).unwrap_or(false);
            if is_req {
                required.push(Value::String(param_name.to_string()));
            }

            let mut prop = serde_json::Map::new();
            match ptype {
                "number" => {
                    prop.insert("type".into(), json!("number"));
                }
                "boolean" => {
                    prop.insert("type".into(), json!("boolean"));
                }
                "array" => {
                    prop.insert("type".into(), json!("array"));
                }
                "object" | "record" => {
                    prop.insert("type".into(), json!("object"));
                }
                "enum" => {
                    prop.insert("type".into(), json!("string"));
                    if let Some(serde_yaml::Value::Sequence(vals)) = pm.get("values") {
                        let arr: Vec<Value> = vals
                            .iter()
                            .filter_map(|v| v.as_str().map(|s| json!(s)))
                            .collect();
                        prop.insert("enum".into(), Value::Array(arr));
                    }
                }
                _ => {
                    prop.insert("type".into(), json!("string"));
                }
            }
            if !desc.is_empty() {
                prop.insert("description".into(), json!(desc));
            }
            props.insert(param_name.to_string(), Value::Object(prop));
        }
    }

    json!({
        "type": "object",
        "properties": Value::Object(props),
        "required": Value::Array(required),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_embedded_schema_with_slides_toolset_and_access_control() {
        let reg = SchemaRegistry::load_embedded().expect("embedded schema should parse");
        assert!(reg.toolsets.contains_key("slides"));
        let slides = &reg.toolsets["slides"];
        assert!(slides.contains(&"get_canvas_grid".to_string()));
        assert!(slides.contains(&"create_slide".to_string()));
        assert!(slides.contains(&"create_slide_row".to_string()));
        assert!(slides.contains(&"export_to_file".to_string()));

        // Internal chunk methods must never appear
        assert!(!reg.tools.contains_key("export_resolve_targets"));
        assert!(!reg.tools.contains_key("export_file_start"));
        assert!(!reg.tools.contains_key("export_file_chunk"));
        assert!(!reg.tools.contains_key("export_file_release"));

        // Access control parity
        assert!(reg.is_tool_blocked("get_canvas_grid", AccessLevel::Read).is_none());
        assert!(reg.is_tool_blocked("create_slide", AccessLevel::Read).is_some());
        assert!(reg.is_tool_blocked("export_to_file", AccessLevel::Read).is_some());
        assert!(reg.is_tool_blocked("create_slide", AccessLevel::Create).is_none());
        assert!(reg.is_tool_blocked("export_to_file", AccessLevel::Create).is_none());
    }
}

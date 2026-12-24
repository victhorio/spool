//! Optional labels and content order. The searchable spans own text boundaries.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Outline {
    parts: Option<Vec<Marker>>,
    agent: Option<String>,
    model: Option<String>,
    description: Option<String>,
    status: Option<String>,
    reason: Option<String>,
    preview: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Marker {
    Text {},
    Tool {
        name: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        failed: bool,
        // Previews can contain tool inputs and belong only in the private web reader.
        #[serde(skip_serializing)]
        preview: Option<String>,
    },
    File {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mime: Option<String>,
    },
    Reasoning {},
    Error {},
    Other {},
}

fn label(value: &str, limit: usize) -> bool {
    value.len() <= limit && !value.contains('\0')
}

pub(crate) fn valid(raw: &RawValue, role: &str, prose: usize, tools: usize) -> bool {
    if raw.get().len() > 4096 || !raw.get().starts_with('{') {
        return false;
    }
    let Ok(outline) = serde_json::from_str::<Outline>(raw.get()) else {
        return false;
    };
    for (field, limit, allowed) in [
        (
            outline.agent,
            128,
            matches!(role, "assistant" | "agent-switched"),
        ),
        (outline.model, 128, role == "model-switched"),
        (
            outline.description,
            256,
            matches!(role, "system" | "synthetic"),
        ),
        (outline.status, 128, matches!(role, "compaction" | "shell")),
        (outline.reason, 128, role == "compaction"),
        (outline.preview, 163, role == "shell"),
    ] {
        if field.is_some_and(|s| !allowed || !label(&s, limit)) {
            return false;
        }
    }
    let Some(parts) = outline.parts else {
        return !matches!(role, "assistant" | "user");
    };
    let mut texts = 0;
    let mut calls = 0;
    for (index, marker) in parts.iter().enumerate() {
        match (role, marker) {
            ("assistant", Marker::Text {}) => texts += 1,
            ("assistant", Marker::Tool { name, preview, .. })
                if label(name, 128) && preview.as_deref().is_none_or(|s| label(s, 163)) =>
            {
                calls += 1;
            }
            ("user" | "assistant", Marker::File { name, mime })
                if name.as_deref().is_none_or(|s| label(s, 256))
                    && mime.as_deref().is_none_or(|s| label(s, 128)) => {}
            ("assistant", Marker::Reasoning {} | Marker::Other {}) => {}
            ("assistant", Marker::Error {}) if index + 1 == parts.len() => {}
            _ => return false,
        }
    }
    calls == tools
        && match role {
            "user" => prose <= 1,
            "assistant" => texts == prose,
            _ => false,
        }
}

/// Keep failures visible even when many distinct successful calls precede them.
pub(crate) fn activity(outline: Option<Outline>, has_tools: bool, empty: bool) -> Vec<Value> {
    let mut hints = Vec::new();
    for part in outline.and_then(|o| o.parts).unwrap_or_default() {
        if matches!(part, Marker::Text {}) {
            continue;
        }
        let priority = match part {
            Marker::Error {} => 2,
            Marker::Tool { failed: true, .. } => 1,
            _ => 0,
        };
        let hint = (priority, json!(part));
        if hints.contains(&hint) {
            continue;
        }
        if hints.len() == 6 {
            let Some(index) =
                (0..priority).find_map(|level| hints.iter().rposition(|(p, _)| *p == level))
            else {
                continue;
            };
            hints.remove(index);
        }
        hints.push(hint);
    }
    if hints.is_empty() {
        if has_tools {
            return vec![json!({"kind":"tool"})];
        } else if empty {
            return vec![json!({"kind":"details"})];
        }
    }
    hints.into_iter().map(|(_, hint)| hint).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failures_survive_a_full_activity_sample() {
        let mut parts: Vec<_> = (0..8)
            .map(|i| json!({"kind":"tool","name":i.to_string()}))
            .collect();
        parts.push(json!({"kind":"tool","name":"build","failed":true,"preview":"private"}));
        parts.push(json!({"kind":"error"}));
        let outline = serde_json::from_value(json!({"parts":parts})).unwrap();
        let hints = activity(Some(outline), true, false);
        assert_eq!(hints.len(), 6);
        assert_eq!(
            hints[4],
            json!({"kind":"tool","name":"build","failed":true})
        );
        assert_eq!(hints[5], json!({"kind":"error"}));
    }
}

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::reference::Focus;

use super::Find;

/// Continues an agent tool result; see [`crate::page`] for the encoding.
#[derive(Serialize, Deserialize)]
pub(super) enum Cursor {
    Find {
        query: Find,
        after: FindKey,
    },
    Search {
        source: Uuid,
        session: String,
        query: String,
        revision: i64,
        include_tools: bool,
        limit: Option<u16>,
        before: i32,
    },
    // Keep the original Read variant and field order for full-text cursors.
    Read(ReadPosition),
    Conversation(ReadPosition),
    Discover {
        query: Find,
        after: FindKey,
    },
    Timeline {
        position: ReadPosition,
        include_details: bool,
    },
    Hit {
        position: ReadPosition,
        focus: Focus,
    },
    TimelineAt {
        position: ReadPosition,
        include_details: bool,
        fingerprint: [u8; 32],
    },
}

#[derive(Serialize, Deserialize)]
pub(super) struct ReadPosition {
    pub source: Uuid,
    pub session: String,
    pub revision: i64,
    pub start: i32,
    pub end: i32,
    pub offset: i64,
}

impl ReadPosition {
    pub fn encode(self, include_details: bool) -> String {
        crate::page::encode(&if include_details {
            Cursor::Read(self)
        } else {
            Cursor::Conversation(self)
        })
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct FindKey {
    pub score: i32,
    pub activity: i64,
    pub source: Uuid,
    pub session: String,
}

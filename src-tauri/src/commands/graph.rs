//! Compact IPC projection. Numeric identity stays in core; JavaScript receives
//! virtual addresses as hex strings, never lossy JSON numbers.
use joybug_core::{
    function_graph::{build_function_graph, EdgeKind},
    interfaces::Architecture,
    protocol::FunctionGraphSnapshot,
};
use serde::{Serialize, Serializer};

use crate::error::{Error, Result};

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GraphOutcome {
    Ok {
        start: Va,
        end: Option<Va>,
        partial: Option<String>,
        blocks: Vec<Block>,
        edges: Vec<Edge>,
    },
    Unavailable { reason: String },
}

#[derive(Serialize)]
pub struct Block {
    start: Va,
    instructions: Vec<Row>,
    exits: Vec<String>,
}

#[derive(Serialize)]
struct Row {
    address: Va,
    mnemonic: String,
    op_str: String,
}

#[derive(Serialize)]
pub struct Edge {
    source: Va,
    target: Va,
    kind: EdgeKind,
}

pub struct Va(u64);

impl Serialize for Va {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_str(&format_args!("{:#x}", self.0))
    }
}

pub(super) fn decode<B: AsRef<[u8]>>(arch: Architecture, snapshot: FunctionGraphSnapshot<B>) -> Result<GraphOutcome> {
    let _span = joybug_core::perf::span("app.function_graph");
    let graph = build_function_graph(arch, snapshot.start, snapshot.function_end, snapshot.bytes.as_ref())
        .map_err(|e| Error::TargetOperation(e.to_string()))?;
    if graph.blocks.is_empty() {
        return Ok(GraphOutcome::Unavailable {
            reason: graph.partial.unwrap_or_else(|| "No decodable instructions at this address".into()),
        });
    }
    Ok(GraphOutcome::Ok {
        start: Va(graph.start),
        end: graph.end.map(Va),
        partial: graph.partial,
        blocks: graph.blocks.into_iter().map(|b| Block {
            start: Va(b.start),
            instructions: b.instructions.into_iter().map(|i| Row {
                address: Va(i.address), mnemonic: i.mnemonic, op_str: i.op_str,
            }).collect(),
            exits: b.exits.into_iter().map(|exit| match exit.target {
                Some(va) => format!("{}: {va:#x}", exit.label),
                None => exit.label.into(),
            }).collect(),
        }).collect(),
        edges: graph.edges.into_iter().map(|e| Edge {
            source: Va(e.source), target: Va(e.target), kind: e.kind,
        }).collect(),
    })
}

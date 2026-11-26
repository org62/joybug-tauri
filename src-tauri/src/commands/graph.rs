//! Compact IPC projection. Numeric identity stays in core; JavaScript receives
//! virtual addresses as hex strings, never lossy JSON numbers.
use std::collections::BTreeMap;

use joybug_core::{
    function_graph::{build_function_graph, EdgeKind, FunctionGraph, GraphOperands},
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
        name: Option<String>,
        symbol_modules: Vec<Va>,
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
    is_flow: bool,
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

/// Sorted keys deduplicate repeated branch/call targets; even a function with
/// thousands of calls needs just one symbol request. Keep unresolved target
/// modules as dependencies so newly loaded symbols can refresh the display.
pub(super) struct LiveNames {
    names: BTreeMap<u64, Option<String>>,
    entry_fallback: Option<String>,
    modules: Vec<u64>,
}

impl LiveNames {
    pub(super) fn resolve(
        client: &mut crate::session::types::DebugSession, pid: u32, start: u64, operands: &GraphOperands,
    ) -> Result<Self> {
        let mut names: BTreeMap<_, _> = std::iter::once(start).chain(operands.targets())
            .map(|va| (va, None)).collect();
        let dependencies = |modules: &[joybug_core::protocol_io::ModuleInfo]| modules.iter()
            .filter(|m| names.range(m.base..).next().is_some_and(|(&va, _)| m.contains(va)))
            .map(|m| m.base).collect::<Vec<_>>();
        let modules = {
            let state = client.state.lock().unwrap();
            if state.modules.is_empty() {
                // Non-invasive Open sessions have no module event cache.
                drop(state);
                dependencies(&client.list_modules(pid).map_err(|e| Error::TargetOperation(e.to_string()))?)
            } else {
                dependencies(&state.modules)
            }
        };
        let results = client.try_resolve_addresses_to_symbols(pid, names.keys().copied().collect())
            .map_err(|e| Error::TargetOperation(e.to_string()))?;
        for (name, hit) in names.values_mut().zip(results) {
            if let Some((module_name, symbol, offset)) = hit {
                *name = joybug_core::interfaces::SymbolInfo {
                    module_name, symbol_name: symbol.name, offset,
                }.exact_name();
            }
        }
        let entry_fallback = if names.get(&start).is_some_and(Option::is_some) {
            None
        } else {
            crate::session::pe_anchors::anchors_for_address(client, pid, start)
                .into_iter().find(|anchor| anchor.start == start).map(|anchor| anchor.label)
        };
        Ok(Self { names, entry_fallback, modules })
    }

    pub(super) fn apply(mut self, graph: &mut FunctionGraph, operands: GraphOperands) -> (Option<String>, Vec<u64>) {
        operands.symbolize(graph, |va| self.names.get(&va)?.as_deref());
        (self.names.remove(&graph.start).flatten().or(self.entry_fallback), self.modules)
    }
}

pub(super) fn decode<B: AsRef<[u8]>>(
    arch: Architecture,
    snapshot: FunctionGraphSnapshot<B>,
    collect_operands: bool,
    annotate: impl FnOnce(&mut FunctionGraph, GraphOperands) -> Result<(Option<String>, Vec<u64>)>,
) -> Result<GraphOutcome> {
    let _span = joybug_core::perf::span("app.function_graph");
    let bytes = snapshot.bytes.as_ref();
    let (mut graph, operands) = if collect_operands {
        GraphOperands::decode(arch, snapshot.start, snapshot.function_end, bytes)
    } else {
        build_function_graph(arch, snapshot.start, snapshot.function_end, bytes)
            .map(|graph| (graph, GraphOperands::default()))
    }.map_err(|e| Error::TargetOperation(e.to_string()))?;
    if graph.blocks.is_empty() {
        return Ok(GraphOutcome::Unavailable {
            reason: graph.partial.unwrap_or_else(|| "No decodable instructions at this address".into()),
        });
    }
    let (name, symbol_modules) = annotate(&mut graph, operands)?;
    Ok(GraphOutcome::Ok {
        start: Va(graph.start),
        end: graph.end.map(Va),
        name,
        symbol_modules: symbol_modules.into_iter().map(Va).collect(),
        partial: graph.partial,
        blocks: graph.blocks.into_iter().map(|b| Block {
            start: Va(b.start),
            instructions: b.instructions.into_iter().map(|i| Row {
                address: Va(i.address), mnemonic: i.mnemonic, op_str: i.op_str,
                is_flow: i.is_flow,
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

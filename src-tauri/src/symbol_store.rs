use crate::state::SymbolOverrideInfo;

static OVERRIDES: crate::data_dir::TargetStore = crate::data_dir::TargetStore::new("symbol_overrides.json");
static FAILED: crate::data_dir::TargetStore = crate::data_dir::TargetStore::new("failed_symbols.json");

pub fn load_symbol_overrides(key: &str) -> Vec<SymbolOverrideInfo> {
    OVERRIDES.load(key)
}

pub fn save_symbol_overrides(key: &str, overrides: &[SymbolOverrideInfo]) {
    OVERRIDES.save(key, overrides);
}

pub fn load_failed_symbols(key: &str) -> Vec<String> {
    FAILED.load(key)
}

pub fn save_failed_symbols(key: &str, modules: &[String]) {
    FAILED.save(key, modules);
}

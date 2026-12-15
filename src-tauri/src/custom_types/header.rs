//! Portable C11 declaration subset. Preprocessing selects tokens; declarations collect
//! names before field types are bound. Only complete headers require a closed layout.
mod expr;
mod preprocess;

use super::{CustomFieldDef, CustomTypeDef, Layouts, TypeEnumValueData};
use preprocess::Macros;
use std::collections::{HashMap, HashSet};
use std::fmt::{Display, Write};

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;
pub(super) const MAX_DEPTH: usize = 128;

#[derive(Debug, thiserror::Error)]
#[error("line {line}, column {column}: {message}")]
pub(super) struct HeaderError {
    line: u32,
    column: u32,
    message: String,
}

#[derive(Clone, Copy, Debug)]
struct Token<'a> {
    text: &'a str,
    line: u32,
    column: u32,
}

const START: Token<'static> = Token {
    text: "",
    line: 1,
    column: 1,
};

impl Token<'_> {
    fn error(self, message: impl Display) -> HeaderError {
        HeaderError {
            line: self.line,
            column: self.column,
            message: message.to_string(),
        }
    }
    fn ident(self) -> bool {
        let mut chars = self.text.chars();
        chars.next().is_some_and(|c| c == '_' || c.is_alphabetic())
            && chars.all(|c| c == '_' || c.is_alphanumeric())
    }
}

/// A slice cursor. Keep the last source position for missing-token diagnostics.
struct Reader<'t, 'a> {
    rest: &'t [Token<'a>],
    last: Token<'a>,
}

impl<'t, 'a> Reader<'t, 'a> {
    fn new(rest: &'t [Token<'a>], last: Token<'a>) -> Self {
        Self { rest, last }
    }
    fn here(&self) -> Token<'a> {
        self.rest.first().copied().unwrap_or(self.last)
    }
    fn peek(&self) -> &'a str {
        self.rest.first().map_or("", |t| t.text)
    }
    fn take(&mut self, text: &str) -> bool {
        if self.peek() != text || self.rest.is_empty() {
            return false;
        }
        self.last = self.rest[0];
        self.rest = &self.rest[1..];
        true
    }
    fn expect(&mut self, text: &str) -> Result<(), HeaderError> {
        if self.take(text) {
            return Ok(());
        }
        let detail = match self.peek() {
            ":" => "bitfields and explicit enum underlying types are unsupported",
            "{" => "inline aggregate members are unsupported",
            "" => "unexpected end of declaration",
            other => other,
        };
        Err(self
            .here()
            .error(format!("expected '{text}', found {detail}")))
    }
    fn name(&mut self) -> Result<Token<'a>, HeaderError> {
        let t = self.here();
        if !t.ident() || t.text.len() > 1024 || !self.take(t.text) {
            return Err(t.error(format!("expected identifier near '{}'", t.text)));
        }
        Ok(t)
    }
    fn until(&mut self, end: &str) -> Result<&'t [Token<'a>], HeaderError> {
        let start = self.rest;
        let mut closing = Vec::new();
        while !self.rest.is_empty() {
            let s = self.peek();
            if closing.is_empty() && s == end {
                break;
            }
            match s {
                "(" => closing.push(")"),
                "[" => closing.push("]"),
                "{" => closing.push("}"),
                ")" | "]" | "}" if closing.pop() != Some(s) => {
                    return Err(self.here().error("mismatched delimiter"))
                }
                _ => {}
            }
            if closing.len() > MAX_DEPTH {
                return Err(self.here().error("declaration nesting exceeds 128"));
            }
            self.take(s);
        }
        if let Some(s) = closing.last() {
            return Err(self.last.error(format!("expected '{s}'")));
        }
        Ok(&start[..start.len() - self.rest.len()])
    }
    fn group(&mut self, open: &str, close: &str) -> Result<&'t [Token<'a>], HeaderError> {
        self.expect(open)?;
        let inside = self.until(close)?;
        self.expect(close)?;
        Ok(inside)
    }
    fn qualifiers(&mut self) {
        while matches!(
            self.peek(),
            "const" | "volatile" | "restrict" | "__restrict" | "__restrict__"
        ) {
            self.take(self.peek());
        }
    }
    fn base(&mut self) -> Result<String, HeaderError> {
        self.qualifiers();
        let mut base = String::new();
        if matches!(self.peek(), "struct" | "union" | "enum") {
            base.push_str(self.peek());
            base.push(' ');
            self.take(self.peek());
            if self.peek() == "{" {
                return Err(self
                    .here()
                    .error("inline aggregate members are unsupported"));
            }
            base.push_str(self.name()?.text);
        } else {
            while matches!(
                self.peek(),
                "signed"
                    | "unsigned"
                    | "short"
                    | "long"
                    | "int"
                    | "char"
                    | "double"
                    | "__int8"
                    | "__int16"
                    | "__int32"
                    | "__int64"
            ) {
                if !base.is_empty() {
                    base.push(' ');
                }
                base.push_str(self.name()?.text);
                self.qualifiers();
                if base.len() > 64 {
                    return Err(self.last.error("invalid primitive type"));
                }
            }
            if base.is_empty() {
                base.push_str(self.name()?.text);
                while self.peek() == ":" && self.rest.get(1).is_some_and(|t| t.text == ":") {
                    self.take(":");
                    self.take(":");
                    base.push_str("::");
                    base.push_str(self.name()?.text);
                    if base.len() > 1024 {
                        return Err(self.last.error("qualified name too long"));
                    }
                }
            }
        }
        self.qualifiers();
        Ok(base)
    }
    fn stars(&mut self) -> Result<usize, HeaderError> {
        let mut n = 0;
        while self.take("*") {
            self.qualifiers();
            n += 1;
            if n > MAX_DEPTH {
                return Err(self.last.error("too many pointer levels"));
            }
        }
        Ok(n)
    }
}

/// Also used for editable, persisted field expressions (no declarator name).
#[derive(Default)]
pub(super) struct FieldType {
    pub base: String,
    pub pointers: usize,
    pub dimensions: Vec<u32>,
    pub callback: Option<String>,
}

impl FieldType {
    pub(super) fn tag(&self) -> Option<(&str, &str)> {
        self.base
            .split_once(' ')
            .filter(|(k, _)| matches!(*k, "struct" | "union" | "enum"))
    }

    pub(super) fn spelling(&self) -> String {
        let mut text = self.base.clone();
        if self.pointers > 0 {
            text.push(' ');
            text.extend(std::iter::repeat_n('*', self.pointers));
        }
        if let Some(params) = &self.callback {
            write!(text, " (*)({params})").unwrap();
        }
        for n in &self.dimensions {
            write!(text, "[{n}]").unwrap();
        }
        text
    }
    pub(super) fn parse(text: &str) -> Result<Self, HeaderError> {
        let tokens = preprocess::lex_field(text)?;
        let mut r = Reader::new(&tokens, START);
        let base = r.base()?;
        let (ty, _) = Constants::default().declarator(&mut r, &base, false)?;
        if !r.rest.is_empty() {
            return Err(r.here().error("unexpected tokens in field type"));
        }
        Ok(ty)
    }
}

#[derive(Default)]
struct Constants<'a> {
    macros: Macros<'a>,
    values: HashMap<&'a str, i64>,
}

impl<'a> Constants<'a> {
    // Constants are expanded only in integer expressions. A macro in a type
    // declaration might change the ABI, even if its spelling is a known type.
    fn check_declaration(&self, tokens: &[Token]) -> Result<(), HeaderError> {
        for t in tokens {
            if self.macros.get(t.text, t.line).is_some() {
                return Err(t.error(format!("unsupported declaration macro {}", t.text)));
            }
        }
        Ok(())
    }

    fn value(&self, t: Token<'a>, tokens: &[Token<'a>]) -> Result<i128, HeaderError> {
        if tokens.is_empty() {
            return Err(t.error("expected a constant expression"));
        }
        expr::evaluate(tokens, &self.macros, &self.values, false)
    }
    fn declarator(
        &self,
        r: &mut Reader<'_, 'a>,
        base: &str,
        named: bool,
    ) -> Result<(FieldType, Token<'a>), HeaderError> {
        let mut ty = FieldType {
            base: base.to_owned(),
            pointers: r.stars()?,
            ..Default::default()
        };
        let before = r.rest;
        let callback = r.take("(");
        if callback {
            r.expect("*")?;
            r.qualifiers();
        }
        let name = if named { r.name()? } else { r.last };
        if callback {
            r.expect(")")?;
            let params = r.group("(", ")")?;
            let mut args = Reader::new(params, name);
            while !args.rest.is_empty() {
                let base = args.base()?;
                let pointers = args.stars()?;
                if base == "void" && pointers == 0 && params.len() != 1 {
                    return Err(name.error("void must be the only callback parameter"));
                }
                if !args.rest.is_empty() && args.peek() != "," {
                    args.name()?;
                }
                if args.rest.is_empty() {
                    break;
                }
                args.expect(",")?;
                if args.take("...") && args.rest.is_empty() {
                    break;
                }
                if args.rest.is_empty() {
                    return Err(name.error("missing callback parameter"));
                }
            }
            self.check_declaration(&before[..before.len() - r.rest.len()])?;
            let mut signature = String::new();
            for t in params {
                if !signature.is_empty() && !matches!(t.text, "*" | "," | ")" | "]") {
                    signature.push(' ');
                }
                signature.push_str(t.text);
            }
            ty.callback = Some(signature);
        } else {
            self.check_declaration(&before[..before.len() - r.rest.len()])?;
            while r.peek() == "[" {
                let n = self.value(name, r.group("[", "]")?)?;
                if n <= 0 || n > i128::from(u32::MAX) {
                    return Err(name.error(format!("{}: invalid array dimension {n}", name.text)));
                }
                ty.dimensions.push(n as u32);
                if ty.dimensions.len() + ty.pointers > MAX_DEPTH {
                    return Err(name.error("declarator nesting exceeds 128"));
                }
            }
        }
        Ok((ty, name))
    }
    fn fields(
        &self,
        r: &mut Reader<'_, 'a>,
        budget: &mut usize,
    ) -> Result<Vec<(Token<'a>, FieldType)>, HeaderError> {
        let mut fields = Vec::new();
        let mut seen = HashSet::new();
        while !r.rest.is_empty() {
            let before = r.rest;
            let base = r.base()?;
            self.check_declaration(&before[..before.len() - r.rest.len()])?;
            loop {
                *budget = budget
                    .checked_sub(base.len() + 64)
                    .ok_or_else(|| r.here().error("too many expanded fields"))?;
                let (ty, name) = self.declarator(r, &base, true)?;
                if !seen.insert(name.text) {
                    return Err(name.error(format!("duplicate field {}", name.text)));
                }
                fields.push((name, ty));
                if !r.take(",") {
                    break;
                }
            }
            r.expect(";")?;
        }
        Ok(fields)
    }
    fn enumerators(
        &mut self,
        r: &mut Reader<'_, 'a>,
    ) -> Result<Vec<TypeEnumValueData>, HeaderError> {
        let mut rows = Vec::new();
        let mut next = 0;
        while !r.rest.is_empty() {
            let t = r.name()?;
            self.check_declaration(&[t])?;
            let value = if r.take("=") {
                self.value(t, r.until(",")?)?
            } else {
                next
            };
            let value = i32::try_from(value)
                .map_err(|_| t.error(format!("{} is outside signed 32-bit enum range", t.text)))?;
            if self.values.insert(t.text, value.into()).is_some() {
                return Err(t.error(format!("duplicate enumerator {}", t.text)));
            }
            rows.push(TypeEnumValueData {
                name: t.text.into(),
                value: value.into(),
            });
            next = i128::from(value) + 1;
            if !r.rest.is_empty() {
                r.expect(",")?;
            }
        }
        Ok(rows)
    }
}

struct Aggregate<'a> {
    name: Token<'a>,
    is_union: bool,
    fields: Vec<(Token<'a>, FieldType)>,
    values: Option<Vec<TypeEnumValueData>>,
}

#[derive(Default)]
struct Names<'a> {
    tags: HashMap<&'a str, &'a str>,
    public: HashMap<&'a str, &'a str>,
    aliases: HashMap<&'a str, (Token<'a>, String, usize)>,
    defined_tags: HashMap<&'a str, &'a str>,
}

impl<'a> Names<'a> {
    fn alias(&mut self, t: Token<'a>, base: String, pointers: usize) -> Result<(), HeaderError> {
        if self.aliases.insert(t.text, (t, base, pointers)).is_some() {
            return Err(t.error(format!("duplicate alias {}", t.text)));
        }
        Ok(())
    }
    fn bind(&self, t: Token, ty: &mut FieldType) -> Result<(), HeaderError> {
        let mut base = ty.base.as_str();
        for _ in 0..MAX_DEPTH {
            if self.public.contains_key(base) {
                break;
            }
            let Some((_, target, pointers)) = self.aliases.get(base) else {
                break;
            };
            ty.pointers += pointers;
            base = target;
        }
        if !self.public.contains_key(base) && self.aliases.contains_key(base) {
            return Err(t.error(format!("recursive or too deeply nested alias {base}")));
        }
        if ty.pointers + ty.dimensions.len() > MAX_DEPTH {
            return Err(t.error("declarator nesting exceeds 128"));
        }
        if let Some((kind, tag)) = base
            .split_once(' ')
            .filter(|(k, _)| matches!(*k, "struct" | "union" | "enum"))
        {
            if self.tags.get(tag).is_some_and(|k| *k != kind) {
                return Err(t.error(format!("conflicting tag {kind} {tag}")));
            }
            if let Some(public) = self.defined_tags.get(tag) {
                base = public;
            }
        } else if !self.public.contains_key(base) {
            if let Some(public) = self.defined_tags.get(base) {
                base = public;
            }
        }
        // Preserve the tag only when a bare spelling would be mistaken for
        // a primitive alias (e.g. a user-defined `struct Word`).
        if let Some(kind) = self.public.get(base) {
            if super::primitive_ref(base).is_some() {
                ty.base = format!("{kind} {base}");
                return Ok(());
            }
        }
        if base != ty.base {
            ty.base = base.to_owned();
        }
        Ok(())
    }
}

/// Only substitute arguments into a single static assertion, never arbitrary code.
fn assertion<'a>(
    r: &mut Reader<'_, 'a>,
    constants: &Constants<'a>,
) -> Result<Option<(Token<'a>, String, i128)>, HeaderError> {
    let start = r.name()?;
    let args = r.group("(", ")")?;
    let mut substituted = Vec::new();
    let condition = if matches!(start.text, "_Static_assert" | "static_assert") {
        r.expect(";")?;
        args
    } else {
        let def = constants
            .macros
            .get(start.text, start.line)
            .ok_or_else(|| start.error(format!("unsupported declaration {}", start.text)))?;
        let params = def
            .params
            .as_ref()
            .ok_or_else(|| start.error("expected assertion wrapper"))?;
        if def.body.is_empty() {
            return Ok(None);
        }
        let mut body = Reader::new(&def.body, start);
        if !body.take("_Static_assert") && !body.take("static_assert") {
            return Err(start.error("unsupported macro declaration"));
        }
        let inner = body.group("(", ")")?;
        if !body.take(";") {
            r.expect(";")?;
        }
        if !body.rest.is_empty() {
            return Err(start.error("unsupported macro body"));
        }
        let mut actual = Reader::new(args, start);
        let mut bindings = HashMap::new();
        for (i, param) in params.iter().enumerate() {
            if i > 0 {
                actual.expect(",")?;
            }
            bindings.insert(*param, actual.until(",")?);
        }
        if !actual.rest.is_empty() {
            return Err(start.error("wrong number of macro arguments"));
        }
        for token in inner {
            if let Some(arg) = bindings.get(token.text) {
                substituted.extend_from_slice(arg);
            } else {
                substituted.push(Token {
                    line: start.line,
                    ..*token
                });
            }
            if substituted.len() > 8192 {
                return Err(start.error("static assertion too large"));
            }
        }
        &substituted
    };
    let mut call = Reader::new(condition, start);
    let mut cond = call.until(",")?;
    if call.take(",")
        && (call.rest.is_empty() || !call.rest.iter().all(|t| t.text.starts_with('"')))
    {
        return Err(start.error("expected static assertion message"));
    }
    while cond.first().is_some_and(|t| t.text == "(") {
        let mut outer = Reader::new(cond, start);
        cond = outer.group("(", ")")?;
        if !outer.rest.is_empty() {
            return Err(start.error("unsupported static assertion"));
        }
    }
    let mut check = Reader::new(cond, start);
    if !check.take("sizeof") {
        return Err(start.error("unsupported static assertion; expected sizeof(Type) == constant"));
    }
    check.expect("(")?;
    let name = check.here();
    let before = check.rest;
    let base = check.base()?;
    constants.check_declaration(&before[..before.len() - check.rest.len()])?;
    check.expect(")")?;
    check.expect("==")?;
    if check.rest.is_empty() {
        return Err(start.error("missing sizeof comparison value"));
    }
    Ok(Some((
        name,
        base,
        expr::assertion_rhs(check.rest, &constants.macros, &constants.values)?,
    )))
}

pub(super) fn parse_header(text: &str) -> Result<Vec<CustomTypeDef>, HeaderError> {
    parse(text, true)
}

pub(super) fn parse_draft(text: &str) -> Result<CustomTypeDef, HeaderError> {
    let mut defs = parse(text, false)?;
    let draft = defs.pop().unwrap();
    if draft.enum_values.is_some() {
        return Err(START.error("Use Import Header for enum definitions"));
    }
    Ok(draft)
}

fn parse(text: &str, strict: bool) -> Result<Vec<CustomTypeDef>, HeaderError> {
    if text.len() > MAX_BYTES {
        return Err(START.error("header exceeds 8 MiB"));
    }
    let source = preprocess::splice(text.strip_prefix('\u{feff}').unwrap_or(text));
    let (tokens, macros) = preprocess::preprocess(&source)?;
    let mut constants = Constants {
        macros,
        values: HashMap::new(),
    };
    let mut names = Names::default();
    let mut types = Vec::new();
    let mut field_budget = 2 * MAX_BYTES;
    let mut assertions = Vec::new();
    let mut r = Reader::new(&tokens, START);
    while !r.rest.is_empty() {
        if r.take(";") {
            continue;
        }
        if r.rest.get(1).is_some_and(|t| t.text == "(") {
            if let Some(assert) = assertion(&mut r, &constants)? {
                assertions.push(assert);
            }
            continue;
        }
        let before = r.rest;
        let typedef = r.take("typedef");
        let keyword = r.here();
        let aggregate = matches!(r.peek(), "struct" | "union" | "enum");
        if aggregate || (!strict && r.peek() == "class") {
            r.take(r.peek());
        } else if typedef {
            let base = r.base()?;
            let stars = r.stars()?;
            names.alias(r.name()?, base, stars)?;
            constants.check_declaration(&before[..before.len() - r.rest.len()])?;
            r.expect(";")?;
            continue;
        } else if strict {
            return Err(keyword.error(format!("unsupported declaration '{}'", keyword.text)));
        }
        let tag = if r.peek() == "{" {
            None
        } else {
            Some(r.name()?)
        };
        constants.check_declaration(&before[..before.len() - r.rest.len()])?;
        if let Some(t) = tag {
            if let Some(previous) = names.tags.insert(t.text, keyword.text) {
                if previous != keyword.text {
                    return Err(t.error(format!("conflicting tag {}", t.text)));
                }
            }
            if r.peek() != "{" {
                if typedef {
                    let stars = r.stars()?;
                    let alias = r.name()?;
                    constants.check_declaration(&[alias])?;
                    if alias.text != t.text || stars > 0 {
                        names.alias(alias, format!("{} {}", keyword.text, t.text), stars)?;
                    }
                }
                r.expect(";")?;
                continue;
            }
        }
        if !strict && !types.is_empty() {
            return Err(
                keyword.error("Paste one definition or use Import Header for multiple types")
            );
        }
        let body = r.group("{", "}")?;
        let name = if typedef && (strict || r.peek() != ";") {
            r.name()?
        } else {
            tag.ok_or_else(|| keyword.error("missing type name"))?
        };
        if strict || !r.rest.is_empty() {
            r.expect(";")?;
        }
        constants.check_declaration(&[name])?;
        let kind = if aggregate { keyword.text } else { "struct" };
        if names.public.insert(name.text, kind).is_some() {
            return Err(name.error(format!("duplicate definition {}", name.text)));
        }
        if let Some(t) = tag {
            if names.defined_tags.insert(t.text, name.text).is_some() {
                return Err(t.error(format!("duplicate definition {}", t.text)));
            }
        }
        if body.is_empty() {
            return Err(name.error(format!("empty definition {}", name.text)));
        }
        let mut fields = Reader::new(body, name);
        let mut item = Aggregate {
            name,
            is_union: keyword.text == "union",
            fields: Vec::new(),
            values: None,
        };
        let result = if keyword.text == "enum" {
            constants
                .enumerators(&mut fields)
                .map(|v| item.values = Some(v))
        } else {
            constants
                .fields(&mut fields, &mut field_budget)
                .map(|v| item.fields = v)
        };
        result.map_err(|mut e| {
            e.message = format!("{}: {}", name.text, e.message);
            e
        })?;
        types.push(item);
    }
    if types.is_empty() {
        return Err(START.error("no complete type definitions"));
    }
    for &(t, ref target, pointers) in names.aliases.values() {
        let mut ty = FieldType {
            base: target.clone(),
            pointers,
            ..Default::default()
        };
        names.bind(t, &mut ty)?;
        // A forward typedef may name the same type as its later definition.
        if names.public.contains_key(t.text)
            && (ty.tag().map_or(ty.base.as_str(), |(_, n)| n) != t.text || ty.pointers != 0)
        {
            return Err(t.error(format!("conflicting typedef {}", t.text)));
        }
    }
    let mut defs = Vec::with_capacity(types.len());
    let mut locations = Vec::with_capacity(types.len());
    let mut bytes = 0;
    for item in types {
        let mut fields = Vec::with_capacity(item.fields.len());
        for (name, mut ty) in item.fields {
            names.bind(name, &mut ty)?;
            let type_expr = ty.spelling();
            bytes += type_expr.len();
            if bytes > 2 * MAX_BYTES {
                return Err(name.error("expanded field types too large"));
            }
            fields.push(CustomFieldDef {
                name: name.text.into(),
                type_expr,
                offset: None,
                comment: None,
            });
        }
        locations.push(item.name);
        defs.push(CustomTypeDef {
            id: String::new(),
            name: item.name.text.into(),
            fields,
            is_union: item.is_union,
            enum_values: item.values,
            size: None,
            comment: None,
        });
    }
    if strict || !assertions.is_empty() {
        let mut offline = |_: &str| None;
        let mut layouts = Layouts::new(&defs, strict, &mut offline);
        for (def, location) in defs.iter().zip(locations) {
            layouts.size(def).map_err(|e| location.error(e))?;
        }
        for (t, base, expected) in assertions {
            let mut ty = FieldType {
                base,
                ..Default::default()
            };
            names.bind(t, &mut ty)?;
            let size = layouts.field_size(&ty).map_err(|e| t.error(e))?;
            if i128::from(size) != expected {
                return Err(t.error(format!("sizeof({}) is {size}, expected {expected}", t.text)));
            }
        }
    }
    Ok(defs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paste_is_a_single_unresolved_draft() {
        let draft = parse_draft("class Entry { _LIST_ENTRY Links; const u32 **slots; }").unwrap();
        assert_eq!(draft.id, "");
        assert_eq!(draft.fields[0].type_expr, "_LIST_ENTRY");
        assert_eq!(draft.fields[1].type_expr, "u32 **");
        let err = parse_draft("struct A { int i; }; struct B { int j; };").unwrap_err();
        assert!(err.message.contains("Import Header"));
    }

    #[test]
    fn use_site_constants_and_physical_positions() {
        let source = "\u{feff}/* λ */\r\n#define N (OTHER + \\\r\n 1u)\r\n#define OTHER 2\r\n\
            #if defined(__cplusplus)\r\n#include \"skip.h\"\r\n#elif __STDC_VERSION__ >= 201112L\r\n\
            enum E { A = N, B, C = ((~1 & 6) + B) * 2 };\r\n#undef OTHER\r\n#define OTHER 7\r\n\
            typedef unsigned short Word;\r\ntypedef struct Tag { Word a[N], b[A]; } Row;\r\n#endif";
        let defs = parse_header(source).unwrap();
        let values = defs[0].enum_values.as_ref().unwrap();
        assert_eq!(
            values.iter().map(|v| v.value).collect::<Vec<_>>(),
            [3, 4, 20]
        );
        assert_eq!(defs[1].fields[0].type_expr, "unsigned short[8]");
        assert_eq!(defs[1].fields[1].type_expr, "unsigned short[3]");
        let error = parse_header("/* λ */\r\nstruct X {\r\n int a:3;\r\n};").unwrap_err();
        assert_eq!((error.line, error.column), (3, 7));
    }
}

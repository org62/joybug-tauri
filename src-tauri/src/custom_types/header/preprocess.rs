//! Select active C11 declarations without expanding their tokens. Expressions and
//! assertion wrappers consult the definitions in force at their own source line.

use super::{expr::evaluate, HeaderError, Token, MAX_DEPTH};
use std::{borrow::Cow, cell::Cell, collections::HashMap};

// The input byte limit alone still permits millions of one-byte tokens.
const MAX_TOKENS: usize = 1 << 20;
const MAX_MACRO_CHANGES: usize = 1 << 16;
const MAX_PARAMS: usize = 256;

pub(super) struct Definition<'a> {
    pub(super) params: Option<Vec<&'a str>>,
    pub(super) body: Vec<Token<'a>>,
}

#[derive(Default)]
pub(super) struct Macros<'a> {
    history: HashMap<&'a str, Vec<(u32, Option<Definition<'a>>)>>,
    changes: usize,
    pub(super) expanded_bytes: Cell<usize>,
}

impl<'a> Macros<'a> {
    pub(super) fn get(&self, name: &str, line: u32) -> Option<&Definition<'a>> {
        let changes = self.history.get(name)?;
        let end = changes.partition_point(|(at, _)| *at <= line);
        changes[..end].last()?.1.as_ref()
    }

    fn record(&mut self, name: Token<'a>, def: Option<Definition<'a>>) -> Result<(), HeaderError> {
        if self.changes == MAX_MACRO_CHANGES {
            return Err(name.error("too many macro definitions or undefinitions"));
        }
        self.changes += 1;
        self.history
            .entry(name.text)
            .or_default()
            .push((name.line, def));
        Ok(())
    }
}

pub(super) struct Source<'a> {
    text: Cow<'a, str>,
    // Byte offsets in the joined text where a new physical line starts.
    splices: Vec<u32>,
}

/// C removes backslash-newline before recognizing even comments or operators.
/// Borrow an unchanged header; otherwise keep just one offset per removed pair.
pub(super) fn splice(text: &str) -> Source<'_> {
    let mut joined = String::new();
    let mut splices = Vec::new();
    let mut start = 0;
    for (at, _) in text.match_indices('\\') {
        let newline = match text.as_bytes().get(at + 1..) {
            Some([b'\r', b'\n', ..]) => 2,
            Some([b'\r' | b'\n', ..]) => 1,
            _ => continue,
        };
        if splices.is_empty() {
            joined.reserve_exact(text.len());
        }
        joined.push_str(&text[start..at]);
        splices.push(joined.len() as u32);
        start = at + 1 + newline;
    }
    let text = if splices.is_empty() {
        Cow::Borrowed(text)
    } else {
        joined.push_str(&text[start..]);
        Cow::Owned(joined)
    };
    Source { text, splices }
}

pub(super) fn preprocess<'a>(
    source: &'a Source<'_>,
) -> Result<(Vec<Token<'a>>, Macros<'a>), HeaderError> {
    let mut macros = Macros::default();
    let version = Token {
        text: "__STDC_VERSION__",
        line: 0,
        column: 1,
    };
    macros.record(
        version,
        Some(Definition {
            params: None,
            body: vec![Token {
                text: "201112L",
                ..version
            }],
        }),
    )?;

    let mut lexer = Lexer::new(&source.text, &source.splices);
    let mut tokens = Vec::new();
    let mut branches = Vec::new();
    while !lexer.rest.is_empty() {
        let start = tokens.len();
        let enabled = active(&branches);
        lexer.read_line(&mut tokens, enabled)?;
        let line = &tokens[start..];
        if line.first().is_some_and(|t| t.text == "#") {
            directive(&line[1..], &mut branches, &mut macros)?;
        } else if enabled {
            continue;
        }
        tokens.truncate(start);
    }
    if let Some(branch) = branches.last() {
        return Err(branch
            .start
            .error("unterminated conditional directive (missing #endif)"));
    }
    Ok((tokens, macros))
}

/// Manual field spellings use the same tokens but cannot introduce directives.
pub(super) fn lex_field(text: &str) -> Result<Vec<Token<'_>>, HeaderError> {
    let mut lexer = Lexer::new(text, &[]);
    let mut tokens = Vec::new();
    while !lexer.rest.is_empty() {
        lexer.read_line(&mut tokens, true)?;
    }
    Ok(tokens)
}

struct Branch<'a> {
    start: Token<'a>,
    parent_active: bool,
    taken: bool,
    active: bool,
    saw_else: bool,
}

fn active(branches: &[Branch<'_>]) -> bool {
    branches.last().is_none_or(|b| b.active)
}

fn directive<'a>(
    line: &[Token<'a>],
    branches: &mut Vec<Branch<'a>>,
    macros: &mut Macros<'a>,
) -> Result<(), HeaderError> {
    let Some((&op, args)) = line.split_first() else {
        return Ok(());
    };
    let enabled = active(branches);
    let name = || match args {
        [t] if t.ident() => Ok(*t),
        _ => Err(op.error(format!("expected one identifier after #{}", op.text))),
    };
    let condition = || {
        if args.is_empty() {
            return Err(op.error(format!("missing expression after #{}", op.text)));
        }
        evaluate(args, macros, &HashMap::new(), true).map(|v| v != 0)
    };
    match op.text {
        "if" | "ifdef" | "ifndef" => {
            if branches.len() == MAX_DEPTH {
                return Err(op.error("conditional nesting limit exceeded"));
            }
            let selected = enabled
                && match op.text {
                    "if" => condition()?,
                    _ => macros.get(name()?.text, op.line).is_some() == (op.text == "ifdef"),
                };
            branches.push(Branch {
                start: op,
                parent_active: enabled,
                taken: selected,
                active: selected,
                saw_else: false,
            });
        }
        "elif" | "else" | "endif" => {
            let branch = branches
                .last_mut()
                .ok_or_else(|| op.error(format!("unmatched #{}", op.text)))?;
            if op.text != "elif" && !args.is_empty() {
                return Err(args[0].error(format!("unexpected tokens after #{}", op.text)));
            }
            if op.text == "endif" {
                branches.pop();
            } else {
                if branch.saw_else {
                    return Err(op.error(format!("#{} after #else", op.text)));
                }
                branch.saw_else = op.text == "else";
                branch.active =
                    branch.parent_active && !branch.taken && (branch.saw_else || condition()?);
                branch.taken |= branch.active;
            }
        }
        _ if !enabled => (),
        "define" => {
            let Some((&name, rest)) = args.split_first().filter(|(t, _)| t.ident()) else {
                return Err(op.error("expected a macro name after #define"));
            };
            macros.record(name, Some(definition(name, rest)?))?;
        }
        "undef" => macros.record(name()?, None)?,
        "pragma" => match args {
            [t] if t.text == "once" => (),
            _ => {
                return Err(op.error(format!(
                    "unsupported #pragma {}",
                    args.first().map_or("", |t| t.text)
                )))
            }
        },
        "include" => match args {
            [open, stem, dot, h, close]
                if open.text == "<"
                    && matches!(stem.text, "stddef" | "stdint")
                    && dot.text == "."
                    && h.text == "h"
                    && close.text == ">"
                    && args.windows(2).all(|w| adjacent(w[0], w[1])) =>
            {
                ()
            }
            _ => {
                return Err(
                    op.error("unsupported #include; only <stddef.h> and <stdint.h> are available")
                )
            }
        },
        _ => return Err(op.error(format!("unsupported directive #{}", op.text))),
    }
    Ok(())
}

fn adjacent(a: Token<'_>, b: Token<'_>) -> bool {
    // Both tokens slice the same joined source, even across physical lines.
    a.text.as_bytes().as_ptr_range().end == b.text.as_ptr()
}

fn definition<'a>(name: Token<'a>, rest: &[Token<'a>]) -> Result<Definition<'a>, HeaderError> {
    // A space or comment before '(' makes this an object-like macro.
    let (params, body) = if rest
        .first()
        .is_some_and(|t| t.text == "(" && adjacent(name, *t))
    {
        let end = rest
            .iter()
            .position(|t| t.text == ")")
            .ok_or_else(|| name.error("unterminated macro parameter list"))?;
        (Some(parameters(&rest[1..end])?), &rest[end + 1..])
    } else {
        (None, rest)
    };
    Ok(Definition {
        params,
        body: body.to_vec(),
    })
}

fn parameters<'a>(tokens: &[Token<'a>]) -> Result<Vec<&'a str>, HeaderError> {
    let mut names = Vec::new();
    for (i, &t) in tokens.iter().enumerate() {
        if i % 2 == 1 {
            if t.text != "," || i + 1 == tokens.len() {
                return Err(t.error("invalid macro parameter list"));
            }
        } else {
            if names.len() == MAX_PARAMS {
                return Err(t.error("too many macro parameters"));
            }
            if !(t.ident() || (t.text == "..." && i + 1 == tokens.len())) || names.contains(&t.text)
            {
                return Err(t.error("invalid or duplicate macro parameter"));
            }
            names.push(t.text);
        }
    }
    Ok(names)
}

struct Lexer<'a> {
    rest: &'a str,
    len: usize,
    splices: &'a [u32],
    line: u32,
    column: u32,
    count: usize,
}

impl<'a> Lexer<'a> {
    fn new(text: &'a str, splices: &'a [u32]) -> Self {
        let mut lexer = Self {
            rest: text,
            len: text.len(),
            splices,
            line: 1,
            column: 1,
            count: 0,
        };
        lexer.consume_splices();
        lexer
    }

    fn at_splice(&self) -> bool {
        self.splices
            .first()
            .is_some_and(|&at| at as usize == self.len - self.rest.len())
    }

    fn consume_splices(&mut self) {
        while self.at_splice() {
            self.line += 1;
            self.column = 1;
            self.splices = &self.splices[1..];
        }
    }

    fn bump(&mut self) -> Option<char> {
        let c = self.rest.chars().next()?;
        self.rest = &self.rest[c.len_utf8()..];
        let c = if c == '\r' || c == '\n' {
            if c == '\r' && !self.at_splice() {
                self.rest = self.rest.strip_prefix('\n').unwrap_or(self.rest);
            }
            self.line += 1;
            self.column = 1;
            '\n'
        } else {
            self.column += 1;
            c
        };
        self.consume_splices();
        Some(c)
    }

    fn quoted(&mut self, quote: char) -> bool {
        while !self.rest.starts_with(['\r', '\n']) {
            match self.bump() {
                Some(ch) if ch == quote => return true,
                Some('\\') => {
                    self.bump();
                }
                Some(_) => (),
                None => break,
            }
        }
        false
    }

    // Consume one logical line, retaining the physical start of each token.
    fn read_line(&mut self, out: &mut Vec<Token<'a>>, enabled: bool) -> Result<(), HeaderError> {
        while !self.rest.is_empty() {
            let start = self.rest;
            let mut token = Token {
                text: "",
                line: self.line,
                column: self.column,
            };
            let c = self.bump().unwrap();
            match c {
                '\n' => break,
                c if c.is_ascii_whitespace() => continue,
                '/' if self.rest.starts_with('/') => {
                    while let Some(ch) = self.bump() {
                        if ch == '\n' {
                            break;
                        }
                    }
                    break;
                }
                '/' if self.rest.starts_with('*') => {
                    self.bump();
                    loop {
                        match self.bump() {
                            Some('*') if self.rest.starts_with('/') => {
                                self.bump();
                                break;
                            }
                            Some(_) => (),
                            None => return Err(token.error("unterminated block comment")),
                        }
                    }
                    continue;
                }
                '"' | '\'' => {
                    if !self.quoted(c) && enabled {
                        return Err(token.error("unterminated quoted literal"));
                    }
                }
                c if c == '_' || c.is_alphanumeric() => {
                    while self
                        .rest
                        .starts_with(|ch: char| ch == '_' || ch.is_alphanumeric())
                    {
                        self.bump();
                    }
                }
                '.' if self.rest.starts_with("..") => {
                    self.bump();
                    self.bump();
                }
                '<' | '>' | '=' | '!' if self.rest.starts_with('=') => {
                    self.bump();
                }
                '<' | '>' | '&' | '|' | '+' | '-' if self.rest.starts_with(c) => {
                    self.bump();
                }
                _ => (),
            }
            token.text = &start[..start.len() - self.rest.len()];
            if self.count == MAX_TOKENS {
                return Err(token.error("header token limit exceeded"));
            }
            self.count += 1;
            out.push(token);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continued_macro_joins_tokens_but_preserves_physical_locations() {
        let source = splice(
            "#define COU\\\r\nNT 1\\\n0 <\\\n< 1\n#if COUNT == 20\n  \\\r\n    COUNT\n#else\n#error wrong count\n#endif",
        );
        let (tokens, macros) = preprocess(&source).unwrap();
        assert_eq!(
            evaluate(&tokens, &macros, &HashMap::new(), false).unwrap(),
            20
        );
        assert_eq!((tokens[0].line, tokens[0].column), (7, 5));
    }
}

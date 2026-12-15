//! Integer constant expressions for C declarations and preprocessing conditions.

use super::{preprocess::Macros, HeaderError, Token, MAX_DEPTH};
use std::{collections::HashMap, slice::Iter};

// Charge both token visits and spelling length, including nested replacements that
// expand to nothing. Share the budget across all expressions in the header.
const MAX_EXPANDED_BYTES: usize = 32 * 1024 * 1024;

struct Input<'t, 'a> {
    source: Iter<'t, Token<'a>>,
    macros: &'t Macros<'a>,
    expansions: Vec<(Token<'a>, Iter<'t, Token<'a>>)>,
}

impl<'a> Input<'_, 'a> {
    fn raw(&mut self) -> Result<Option<Token<'a>>, HeaderError> {
        while let Some((at, body)) = self.expansions.last_mut() {
            if let Some(token) = body.next() {
                let used = self.macros.expanded_bytes.get() + size_of::<Token>() + token.text.len();
                if used > MAX_EXPANDED_BYTES {
                    return Err(at.error("macro expansion limit exceeded"));
                }
                self.macros.expanded_bytes.set(used);
                // Rescan replacements at the invocation, not the definition. An
                // identifier in the body may have been redefined in between.
                return Ok(Some(Token {
                    text: token.text,
                    ..*at
                }));
            }
            self.expansions.pop();
        }
        Ok(self.source.next().copied())
    }

    // Feed replacement tokens directly into the enclosing expression: if A is
    // defined as 1 + 2, A * 3 must evaluate to 7, not 9.
    fn next(&mut self, conditional: bool) -> Result<Option<Token<'a>>, HeaderError> {
        while let Some(token) = self.raw()? {
            if !token.ident() || (conditional && token.text == "defined") {
                return Ok(Some(token));
            }
            let Some(def) = self.macros.get(token.text, token.line) else {
                return Ok(Some(token));
            };
            if def.params.is_some() {
                return Ok(Some(token));
            }
            if self.expansions.len() >= MAX_DEPTH {
                return Err(token.error("macro nesting limit exceeded"));
            }
            if self.expansions.iter().any(|(at, _)| at.text == token.text) {
                return Err(token.error(format_args!("recursive macro '{}'", token.text)));
            }
            self.expansions.push((token, def.body.iter()));
        }
        Ok(None)
    }

    // The operand of defined is the one identifier that must not be expanded.
    fn defined(&mut self, op: Token) -> Result<bool, HeaderError> {
        let missing = || op.error("expected a macro name after 'defined'");
        let first = self.raw()?.ok_or_else(missing)?;
        let parens = first.text == "(";
        let name = if parens {
            self.raw()?.ok_or_else(missing)?
        } else {
            first
        };
        if !name.ident() {
            return Err(missing());
        }
        if parens && self.raw()?.is_none_or(|t| t.text != ")") {
            return Err(op.error("expected ')' after macro name in 'defined'"));
        }
        Ok(self.macros.get(name.text, name.line).is_some())
    }
}

// LLP64: int and long have the same range. The ordering gives the usual
// arithmetic conversions (e.g. signed long long can represent all of unsigned int).
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    I32,
    U32,
    I64,
    U64,
    // Unlike checked layout arithmetic, #if uses unsigned modulo 2^64.
    UintMax,
}

#[derive(Clone, Copy)]
struct Integer {
    kind: Kind,
    value: i128,
}

impl Kind {
    fn convert(self, value: i128) -> i128 {
        match self {
            Self::I32 => value as i32 as i128,
            Self::U32 => value as u32 as i128,
            Self::I64 => value as i64 as i128,
            Self::U64 | Self::UintMax => value as u64 as i128,
        }
    }

    fn result(self, value: i128, op: Token) -> Result<Integer, HeaderError> {
        let converted = self.convert(value);
        if self != Self::UintMax && converted != value {
            return Err(op.error("integer overflow in constant expression"));
        }
        Ok(Integer {
            kind: self,
            value: converted,
        })
    }

    fn boolean(self, value: bool) -> Integer {
        Integer {
            kind: self,
            value: i128::from(value),
        }
    }
}

impl Integer {
    fn literal(token: Token, conditional: bool) -> Result<Self, HeaderError> {
        let number = token.text.trim_end_matches(['u', 'U', 'l', 'L']);
        let suffix = &token.text[number.len()..];
        let long = suffix.trim_matches(['u', 'U']);
        let unsigned = suffix != long;
        if suffix.len() > long.len() + 1 || !matches!(long, "" | "l" | "L" | "ll" | "LL") {
            return Err(token.error("invalid integer suffix"));
        }
        let (digits, radix) = if let Some(hex) = number
            .strip_prefix("0x")
            .or_else(|| number.strip_prefix("0X"))
        {
            (hex, 16)
        } else if number.starts_with('0') {
            (number, 8)
        } else {
            (number, 10)
        };
        let n = u64::from_str_radix(digits, radix)
            .map_err(|_| token.error("invalid or out-of-range integer literal"))?;
        // #if uses intmax_t / uintmax_t even for unsuffixed small integers.
        let narrow = !conditional && long.len() != 2;
        let kind = if narrow && !unsigned && n <= i32::MAX as u64 {
            Kind::I32
        } else if narrow && (unsigned || radix != 10) && n <= u32::MAX as u64 {
            Kind::U32
        } else if !unsigned && n <= i64::MAX as u64 {
            Kind::I64
        } else if unsigned || radix != 10 {
            if conditional {
                Kind::UintMax
            } else {
                Kind::U64
            }
        } else {
            return Err(token.error("signed decimal integer literal out of range"));
        };
        Ok(Self {
            kind,
            value: n.into(),
        })
    }

    fn unary(self, op: Token, int: Kind) -> Result<Self, HeaderError> {
        match op.text {
            "+" => Ok(self),
            "-" => self.kind.result(-self.value, op),
            "~" => self.kind.result(self.kind.convert(!self.value), op),
            "!" => Ok(int.boolean(self.value == 0)),
            _ => unreachable!(),
        }
    }

    fn binary(self, op: Token, right: Self, int: Kind) -> Result<Self, HeaderError> {
        // Shifts preserve the type of the left operand, regardless of the count's type.
        if matches!(op.text, "<<" | ">>") {
            let width = if self.kind <= Kind::U32 { 32 } else { 64 };
            if !(0..width).contains(&right.value) {
                return Err(op.error("shift count out of range"));
            }
            let value = if op.text == "<<" {
                if self.value < 0 {
                    return Err(op.error("left shift of a negative integer"));
                }
                self.value << right.value
            } else {
                self.value >> right.value
            };
            return self.kind.result(value, op);
        }
        let kind = self.kind.max(right.kind);
        let a = kind.convert(self.value);
        let b = kind.convert(right.value);
        // Two 64-bit operands fit in i128 for every operation except multiplication.
        let result = match op.text {
            "+" => a + b,
            "-" => a - b,
            "*" if kind == Kind::UintMax => (a as u64).wrapping_mul(b as u64).into(),
            "*" => a
                .checked_mul(b)
                .ok_or_else(|| op.error("integer multiplication overflow"))?,
            "/" | "%" => {
                if b == 0 {
                    return Err(op.error("division by zero in constant expression"));
                }
                // C requires the quotient to be representable for % as well.
                let quotient = kind.result(a / b, op)?;
                if op.text == "/" {
                    return Ok(quotient);
                }
                a % b
            }
            "&" => a & b,
            "^" => a ^ b,
            "|" => a | b,
            "==" => return Ok(int.boolean(a == b)),
            "!=" => return Ok(int.boolean(a != b)),
            "<" => return Ok(int.boolean(a < b)),
            "<=" => return Ok(int.boolean(a <= b)),
            ">" => return Ok(int.boolean(a > b)),
            ">=" => return Ok(int.boolean(a >= b)),
            "&&" => return Ok(int.boolean(a != 0 && b != 0)),
            "||" => return Ok(int.boolean(a != 0 || b != 0)),
            _ => unreachable!(),
        };
        kind.result(result, op)
    }
}

struct Pending<'a> {
    op: Token<'a>,
    precedence: u8,
    left: Option<Integer>,
    skip_rhs: bool,
}

const EQUALITY: u8 = 6;

fn precedence(op: Token) -> Result<u8, HeaderError> {
    Ok(match op.text {
        ")" | "||" => 1,
        "&&" => 2,
        "|" => 3,
        "^" => 4,
        "&" => 5,
        "==" | "!=" => EQUALITY,
        "<" | "<=" | ">" | ">=" => 7,
        "<<" | ">>" => 8,
        "+" | "-" => 9,
        "*" | "/" | "%" => 10,
        _ => {
            return Err(op.error(format_args!(
                "unexpected '{}' in integer expression",
                op.text
            )))
        }
    })
}

fn reduce(
    stack: &mut Vec<Pending>,
    minimum: u8,
    mut right: Integer,
    int: Kind,
) -> Result<Integer, HeaderError> {
    while stack.last().is_some_and(|top| top.precedence >= minimum) {
        let top = stack.pop().unwrap();
        // Parse short-circuited operands for syntax, but don't execute them.
        if stack.last().is_some_and(|outer| outer.skip_rhs) {
            continue;
        }
        right = match top.left {
            Some(left) => left.binary(top.op, right, int)?,
            None => right.unary(top.op, int)?,
        };
    }
    Ok(right)
}

pub(super) fn evaluate<'a>(
    tokens: &[Token<'a>],
    macros: &Macros<'a>,
    enumerators: &HashMap<&'a str, i64>,
    conditional: bool,
) -> Result<i128, HeaderError> {
    let mode = if conditional {
        Mode::Conditional
    } else {
        Mode::Constant
    };
    evaluate_inner(tokens, macros, enumerators, mode)
}

pub(super) fn assertion_rhs<'a>(
    tokens: &[Token<'a>],
    macros: &Macros<'a>,
    enumerators: &HashMap<&'a str, i64>,
) -> Result<i128, HeaderError> {
    evaluate_inner(tokens, macros, enumerators, Mode::AssertionRhs)
}

#[derive(PartialEq)]
enum Mode {
    Constant,
    Conditional,
    AssertionRhs,
}

/// Evaluate a nonempty expression. Both macro and operator stacks are iterative
/// so deep input cannot exhaust the native stack, including in debug builds.
fn evaluate_inner<'a>(
    tokens: &[Token<'a>],
    macros: &Macros<'a>,
    enumerators: &HashMap<&'a str, i64>,
    mode: Mode,
) -> Result<i128, HeaderError> {
    let conditional = mode == Mode::Conditional;
    let mut input = Input {
        source: tokens.iter(),
        macros,
        expansions: Vec::new(),
    };
    let int = if conditional { Kind::I64 } else { Kind::I32 };
    let mut stack = Vec::new();
    let mut value = None;
    while let Some(op) = input.next(conditional)? {
        let (precedence, left) = if let Some(right) = value.take() {
            let rank = precedence(op)?;
            let result = reduce(&mut stack, rank, right, int)?;
            if op.text == ")" {
                // Only an opening parenthesis has precedence zero.
                stack
                    .pop()
                    .ok_or_else(|| op.error("unmatched ')' in integer expression"))?;
                value = Some(result);
                continue;
            }
            // In sizeof(T) == X, an ungrouped operator at or below equality
            // binds to the comparison, not just to X. Check after expansion.
            if mode == Mode::AssertionRhs
                && rank <= EQUALITY
                && !stack.iter().any(|outer| outer.precedence == 0)
            {
                return Err(op.error("unsupported assertion: expected sizeof(type) == constant"));
            }
            (rank, Some(result))
        } else {
            match op.text {
                "(" => (0, None),
                "+" | "-" | "~" | "!" => (11, None),
                _ => {
                    value = Some(if conditional && op.text == "defined" {
                        int.boolean(input.defined(op)?)
                    } else if op.ident() {
                        if conditional {
                            int.boolean(false)
                        } else {
                            let n = enumerators.get(op.text).ok_or_else(|| {
                                op.error(format_args!("unknown integer constant '{}'", op.text))
                            })?;
                            int.result((*n).into(), op)?
                        }
                    } else if op.text.starts_with(|c: char| c.is_ascii_digit()) {
                        Integer::literal(op, conditional)?
                    } else {
                        return Err(op.error("expected an integer constant"));
                    });
                    continue;
                }
            }
        };
        if stack.len() >= MAX_DEPTH {
            return Err(op.error("integer expression nesting limit exceeded"));
        }
        let skip_rhs = stack.last().is_some_and(|outer| outer.skip_rhs)
            || left.is_some_and(|n| match op.text {
                "&&" => n.value == 0,
                "||" => n.value != 0,
                _ => false,
            });
        stack.push(Pending {
            op,
            precedence,
            left,
            skip_rhs,
        });
    }
    let right =
        value.ok_or_else(|| tokens.last().unwrap().error("expected an integer constant"))?;
    let result = reduce(&mut stack, 1, right, int)?;
    if let Some(open) = stack.last() {
        return Err(open.op.error("missing ')' in integer expression"));
    }
    Ok(result.value)
}

#[test]
fn preprocessor_wraps_unsigned_arithmetic_but_layouts_check_it() {
    let macros = Macros::default();
    let values = HashMap::new();
    for (expression, expected) in [
        ("- 1U > 0", 1),
        ("0U - 1U", u64::MAX as i128),
        ("0xffffffffffffffffU + 1", 0),
        ("0xffffffffffffffffU * 0xffffffffffffffffU", 1),
        ("0x8000000000000000U << 1", 0),
    ] {
        let tokens: Vec<_> = expression
            .split_whitespace()
            .map(|text| Token {
                text,
                line: 1,
                column: 1,
            })
            .collect();
        assert_eq!(
            evaluate(&tokens, &macros, &values, true).unwrap(),
            expected,
            "{expression}"
        );
        assert!(
            evaluate(&tokens, &macros, &values, false).is_err(),
            "{expression}"
        );
    }
}

#[test]
fn assertion_equality_must_be_outermost() {
    let tokens = ["(", "2", "&&", "1", ")"].map(|text| Token {
        text,
        line: 1,
        column: 1,
    });
    let macros = Macros::default();
    let values = HashMap::new();
    assert!(assertion_rhs(&tokens[1..4], &macros, &values).is_err());
    assert_eq!(assertion_rhs(&tokens, &macros, &values).unwrap(), 1);
}

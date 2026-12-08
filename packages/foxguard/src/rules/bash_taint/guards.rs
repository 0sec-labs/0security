//! Fail-closed allowlist and fixed-prefix guards for the Bash taint engine.

use super::{
    bash_taint_path_sinks, bash_taint_url_sinks, command_name, guarded_variable_name,
    last_named_child, node_text, only_named_child, NodeMatcher, TaintSpec,
};
use tree_sitter::Node;

/// What a guard proved about a variable on the path that continues past it.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum GuardFact {
    /// The value is exactly one of a fixed set of literal strings.
    Literal,
    /// The value starts with a fixed absolute directory prefix (`/a/b/*`).
    PathPrefix,
    /// The value starts with a fixed `http(s)://host/` prefix.
    UrlPrefix,
    /// The value contains no `..` (rejected by `*..*`).
    NoDotDot,
}

type GuardFacts = std::collections::HashSet<(String, GuardFact)>;

/// Which fixed-prefix proofs the current rule can honour. A literal allowlist
/// is a complete proof for every rule; a prefix only bounds a path or a URL
/// host, so it never clears a command-execution sink (`eval "$v"` with
/// `v=/tmp/x/a; rm -rf ~` still runs).
struct GuardScope {
    path: bool,
    url: bool,
}

fn call_names(matchers: &[NodeMatcher]) -> Vec<&str> {
    matchers
        .iter()
        .filter_map(|m| match m {
            NodeMatcher::Call { canonical, .. } => Some(canonical.as_str()),
            _ => None,
        })
        .collect()
}

fn guard_scope(spec: &TaintSpec) -> GuardScope {
    let sinks = call_names(&spec.sinks);
    let all_in = |set: Vec<NodeMatcher>| {
        let set = call_names(&set)
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();
        !sinks.is_empty()
            && sinks.len() == spec.sinks.len()
            && sinks.iter().all(|n| set.iter().any(|s| s == n))
    };
    GuardScope {
        path: all_in(bash_taint_path_sinks()),
        url: all_in(bash_taint_url_sinks()),
    }
}

/// The variables a fail-closed guard clears for the statements after it.
///
/// Only a guard that sits directly in the scope body counts: inside an `if`,
/// loop or subshell, `exit`/`return` does not stop the statements after the
/// enclosing block. Recognised shapes (the reject branch must end in `exit` or
/// `return`):
///
/// ```bash
/// [[ "$v" == /fixed/dir/* && "$v" != *..* ]] || return 1
/// if [[ "$v" != /fixed/dir/* ]]; then exit 1; fi
/// case "$v" in a|b|c) ;; *) exit 1 ;; esac
/// ```
pub(super) fn scope_guard_clears(node: Node<'_>, source: &str, spec: &TaintSpec) -> Vec<String> {
    if !matches!(node.kind(), "list" | "if_statement" | "case_statement") || !in_scope_body(node) {
        return Vec::new();
    }
    let Some(facts) = guard_facts(node, source) else {
        return Vec::new();
    };
    let scope = guard_scope(spec);
    let mut cleared: Vec<String> = Vec::new();
    for (var, fact) in &facts {
        let proven = match fact {
            GuardFact::Literal => true,
            GuardFact::PathPrefix => {
                scope.path && facts.contains(&(var.clone(), GuardFact::NoDotDot))
            }
            GuardFact::UrlPrefix => scope.url,
            GuardFact::NoDotDot => false,
        };
        if proven && !cleared.contains(var) {
            cleared.push(var.clone());
        }
    }
    cleared
}

/// True when `node` is a direct statement of the program or of a function body.
fn in_scope_body(node: Node<'_>) -> bool {
    match node.parent() {
        Some(p) if p.kind() == "program" => true,
        Some(p) if p.kind() == "compound_statement" => p
            .parent()
            .is_some_and(|g| g.kind() == "function_definition"),
        _ => false,
    }
}

fn guard_facts(node: Node<'_>, source: &str) -> Option<GuardFacts> {
    match node.kind() {
        // `[[ C ]] || exit`: the rest runs only when C held.
        "list" => {
            if node.named_child_count() != 2 {
                return None;
            }
            let mut cursor = node.walk();
            let ops: Vec<&str> = node
                .children(&mut cursor)
                .filter(|c| !c.is_named())
                .map(|c| node_text(c, source))
                .collect();
            if ops != ["||"] || !is_terminator_block(node.named_child(1)?, source) {
                return None;
            }
            Some(expr_facts(node.named_child(0)?, source, true))
        }
        // `if C; then …exit; fi`: the rest runs only when C failed.
        "if_statement" => {
            let condition = node.child_by_field_name("condition")?;
            let mut cursor = node.walk();
            let mut last_body = None;
            for (i, child) in node.children(&mut cursor).enumerate() {
                if node.field_name_for_child(i as u32) == Some("condition") || !child.is_named() {
                    continue;
                }
                if child.kind() != "command" {
                    // `elif` / `else` or a nested compound form.
                    return None;
                }
                last_body = Some(child);
            }
            if !is_terminator_block(last_body?, source) {
                return None;
            }
            Some(expr_facts(condition, source, false))
        }
        "case_statement" => case_facts(node, source),
        _ => None,
    }
}

fn is_terminator_block(node: Node<'_>, source: &str) -> bool {
    match node.kind() {
        "command" => matches!(
            command_name(node, source).as_deref(),
            Some("exit" | "return")
        ),
        "compound_statement" => last_named_child(node)
            .is_some_and(|last| last.kind() == "command" && is_terminator_block(last, source)),
        _ => false,
    }
}

/// Facts that hold after evaluating `node` when it came out `truth`.
fn expr_facts(node: Node<'_>, source: &str, truth: bool) -> GuardFacts {
    let empty = GuardFacts::new();
    match node.kind() {
        "test_command" | "parenthesized_expression" => match only_named_child(node) {
            Some(inner) => expr_facts(inner, source, truth),
            None => empty,
        },
        "unary_expression" => {
            let negation = node
                .child_by_field_name("operator")
                .is_some_and(|op| node_text(op, source) == "!");
            match (negation, last_named_child(node)) {
                (true, Some(inner)) => expr_facts(inner, source, !truth),
                _ => empty,
            }
        }
        "binary_expression" => {
            let (Some(op), Some(left), Some(right)) = (
                node.child_by_field_name("operator"),
                node.child_by_field_name("left"),
                node.child_by_field_name("right"),
            ) else {
                return empty;
            };
            match node_text(op, source) {
                oper @ ("&&" | "||") => {
                    let l = expr_facts(left, source, truth);
                    let r = expr_facts(right, source, truth);
                    // `a && b` true and `a || b` false hold both sides; the
                    // other two only hold what both sides share.
                    if (oper == "&&") == truth {
                        l.union(&r).cloned().collect()
                    } else {
                        l.intersection(&r).cloned().collect()
                    }
                }
                cmp @ ("==" | "=" | "!=") => {
                    let matched = (cmp != "!=") == truth;
                    let Some(var) = guarded_variable_name(left) else {
                        return empty;
                    };
                    let var = node_text(var, source).to_string();
                    pattern_facts(right, source, matched)
                        .into_iter()
                        .map(|f| (var.clone(), f))
                        .collect()
                }
                _ => empty,
            }
        }
        _ => empty,
    }
}

/// Facts from a value matching (`matched`) or not matching a glob pattern.
fn pattern_facts(pattern: Node<'_>, source: &str, matched: bool) -> Vec<GuardFact> {
    let Some(segments) = pattern_segments(pattern, source) else {
        return Vec::new();
    };
    if !matched {
        return if is_bare_pattern(&Some(segments), "*..*") {
            vec![GuardFact::NoDotDot]
        } else {
            Vec::new()
        };
    }
    segments_facts(&segments)
}

fn segments_facts(segments: &[(String, bool)]) -> Vec<GuardFact> {
    match literal_or_prefix(segments) {
        Some((_, false)) => vec![GuardFact::Literal],
        Some((prefix, true)) => prefix_facts(&prefix),
        None => Vec::new(),
    }
}

fn is_bare_pattern(segments: &Option<Vec<(String, bool)>>, text: &str) -> bool {
    segments
        .as_ref()
        .is_some_and(|v| v.len() == 1 && !v[0].1 && v[0].0 == text)
}

fn prefix_facts(prefix: &str) -> Vec<GuardFact> {
    let mut facts = Vec::new();
    if prefix.len() > 1
        && prefix.starts_with('/')
        && prefix.ends_with('/')
        && !prefix.split('/').any(|c| c == "..")
    {
        facts.push(GuardFact::PathPrefix);
    }
    if let Some(rest) = prefix
        .strip_prefix("https://")
        .or_else(|| prefix.strip_prefix("http://"))
    {
        if let Some((host, _)) = rest.split_once('/') {
            let host_ok = !host.is_empty()
                && host
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'));
            if host_ok && prefix.ends_with('/') {
                facts.push(GuardFact::UrlPrefix);
            }
        }
    }
    facts
}

/// Split a pattern operand into `(text, quoted)` segments. Anything with an
/// expansion, escape or substitution is not a fixed pattern.
fn pattern_segments(node: Node<'_>, source: &str) -> Option<Vec<(String, bool)>> {
    match node.kind() {
        "word" | "extglob_pattern" | "number" => {
            let text = node_text(node, source);
            (!text.contains('\\')).then(|| vec![(text.to_string(), false)])
        }
        "string" => {
            let text = node_text(node, source);
            let inner = text.strip_prefix('"')?.strip_suffix('"')?;
            (!inner.contains(['\\', '$', '`'])).then(|| vec![(inner.to_string(), true)])
        }
        "raw_string" => {
            let text = node_text(node, source);
            let inner = text.strip_prefix('\'')?.strip_suffix('\'')?;
            Some(vec![(inner.to_string(), true)])
        }
        "concatenation" => {
            let mut out = Vec::new();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                out.extend(pattern_segments(child, source)?);
            }
            Some(out)
        }
        _ => None,
    }
}

/// `(text, true)` for `literal-prefix*`, `(text, false)` for a pure literal.
fn literal_or_prefix(segments: &[(String, bool)]) -> Option<(String, bool)> {
    let mut text = String::new();
    let last = segments.len().checked_sub(1)?;
    for (i, (seg, quoted)) in segments.iter().enumerate() {
        if *quoted {
            text.push_str(seg);
            continue;
        }
        let mut chars = seg.chars().peekable();
        while let Some(c) = chars.next() {
            if c.is_ascii_alphanumeric()
                || matches!(c, '_' | '.' | '/' | ':' | '@' | '%' | '+' | '=' | ',' | '-')
            {
                text.push(c);
            } else if c == '*' && i == last && chars.peek().is_none() && !text.is_empty() {
                return Some((text, true));
            } else {
                return None;
            }
        }
    }
    (!text.is_empty()).then_some((text, false))
}

/// `case "$v" in … esac` where every arm that lets execution continue proves
/// the same fact and the catch-all arm rejects.
fn case_facts(node: Node<'_>, source: &str) -> Option<GuardFacts> {
    let var = node_text(
        guarded_variable_name(node.child_by_field_name("value")?)?,
        source,
    )
    .to_string();
    let mut cursor = node.walk();
    let mut default_rejects = false;
    let mut dotdot_rejected = false;
    let mut continuing: Vec<Vec<GuardFact>> = Vec::new();
    for item in node.named_children(&mut cursor) {
        if item.kind() != "case_item" {
            continue;
        }
        let text = node_text(item, source).trim_end();
        if text.ends_with(";&") || text.ends_with(";;&") {
            return None;
        }
        let mut c2 = item.walk();
        let mut patterns = Vec::new();
        let mut last_cmd = None;
        for (i, child) in item.children(&mut c2).enumerate() {
            if item.field_name_for_child(i as u32) == Some("value") {
                patterns.push(child);
            } else if child.is_named() {
                last_cmd = Some(child);
            }
        }
        let rejects = last_cmd.is_some_and(|c| is_terminator_block(c, source));
        let segs: Vec<Option<Vec<(String, bool)>>> = patterns
            .iter()
            .map(|p| pattern_segments(*p, source))
            .collect();
        if rejects {
            default_rejects |= segs.iter().any(|s| is_bare_pattern(s, "*"));
            if continuing.is_empty() && segs.iter().any(|s| is_bare_pattern(s, "*..*")) {
                dotdot_rejected = true;
            }
        } else {
            // The arm's guarantee is the weakest of its patterns.
            let mut arm: Option<Vec<GuardFact>> = None;
            for s in &segs {
                let f = s.as_deref().map(segments_facts).unwrap_or_default();
                arm = Some(match arm {
                    None => f,
                    Some(prev) => prev.into_iter().filter(|x| f.contains(x)).collect(),
                });
            }
            continuing.push(arm.unwrap_or_default());
        }
    }
    if !default_rejects || continuing.is_empty() {
        return None;
    }
    let mut common = continuing[0].clone();
    for arm in &continuing[1..] {
        common.retain(|x| arm.contains(x));
    }
    let mut facts: GuardFacts = common.into_iter().map(|f| (var.clone(), f)).collect();
    if dotdot_rejected {
        facts.insert((var, GuardFact::NoDotDot));
    }
    Some(facts)
}

pub(super) fn rewrites_positional_parameters(node: Node<'_>, source: &str) -> bool {
    match command_name(node, source).as_deref() {
        Some("shift") => true,
        Some("set") => node
            .child_by_field_name("argument")
            .is_some_and(|a| node_text(a, source) == "--"),
        _ => false,
    }
}

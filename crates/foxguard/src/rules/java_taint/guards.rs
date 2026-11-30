//! Java taint families that need more than a sink list: XXE (per-factory
//! hardening), reflected XSS (writer sinks plus HTML encoders) and open
//! redirect (sinks plus a dominating allow-list check).
//!
//! The specs live here, next to the guards that qualify their sinks, so the
//! rest of `java_taint.rs` only gains one registry line per family and one
//! hook call in the sink walk. Policy (see `docs/precision.md`): a guard may
//! suppress a finding only when it dominates the sink, every suppression has
//! an unsafe-twin fixture, and anything the guards cannot prove stays a
//! finding (XXE excepted: an unresolvable factory is not reported at all, as
//! the file-level `java/no-xxe` rule covers the creation site).

use super::*;

pub(super) const XXE_RULE: &str = "java/taint-xxe";
pub(super) const XSS_RULE: &str = "java/taint-xss";
pub(super) const OPEN_REDIRECT_RULE: &str = "java/taint-open-redirect";

/// Marker carried by every XXE sink description; selects the hardening guard.
const XXE_MARK: &str = "no XXE hardening on its factory";
const D_XSS_WRITER: &str = "servlet response writer with unencoded tainted output";
const D_SEND_REDIRECT: &str = "sendRedirect() with tainted target";
const D_REDIRECT_VIEW: &str = "RedirectView() with tainted target";
const D_MODEL_AND_VIEW: &str = "ModelAndView(\"redirect:...\") with tainted target";
const D_LOCATION_HEADER: &str = "Location header set from a tainted value";
const D_LOCATION_SETTER: &str = "Location set from a tainted URI";
const D_RETURN_REDIRECT: &str = "returned \"redirect:\" view with tainted target";
/// Sentinel sink handled by [`check_return_redirect`] (a `return` statement).
const RETURN_REDIRECT_SINK: &str = "return redirect:";

// ─── Specs ────────────────────────────────────────────────────────────────

fn xxe_sink(types: &[&str], hints: &[&str], methods: &[&str], idx: &[usize]) -> NodeMatcher {
    let ty = types.first().copied().unwrap_or("XML parser");
    NodeMatcher::TypedReceiverCall {
        receiver_types: strings(types),
        receiver_hints: strings(hints),
        methods: strings(methods),
        arg_indices: idx.to_vec(),
        fixed_program_safe: false,
        description: format!("{ty} on tainted XML with {XXE_MARK}"),
    }
}

pub(super) fn xxe_spec() -> TaintSpec {
    TaintSpec {
        sources: java_taint_sources(),
        sinks: vec![
            xxe_sink(
                &["DocumentBuilder"],
                &["newdocumentbuilder()"],
                &["parse"],
                &[],
            ),
            xxe_sink(&["SAXParser"], &["newsaxparser()"], &["parse"], &[]),
            xxe_sink(
                &["XMLReader"],
                &["getxmlreader()", "createxmlreader("],
                &["parse"],
                &[],
            ),
            xxe_sink(&["Transformer"], &["newtransformer("], &["transform"], &[0]),
            xxe_sink(&["Validator"], &["newvalidator()"], &["validate"], &[0]),
            xxe_sink(&["SchemaFactory"], &[], &["newSchema"], &[]),
            xxe_sink(
                &["XMLInputFactory"],
                &[],
                &["createXMLStreamReader", "createXMLEventReader"],
                &[],
            ),
            xxe_sink(
                &["TransformerFactory"],
                &[],
                &["newTransformer", "newTemplates"],
                &[0],
            ),
        ],
        sanitizers: vec![],
    }
}

pub(super) fn xss_spec() -> TaintSpec {
    let html_encoders = [
        "Encode.forHtml",
        "Encode.forHtmlContent",
        "Encode.forHtmlAttribute",
        "Encode.forHtmlUnquotedAttribute",
        "Encode.forXml",
        "Encode.forXmlContent",
        "Encode.forXmlAttribute",
        "encoder.encodeForHTML",
        "encoder.encodeForHTMLAttribute",
        "StringEscapeUtils.escapeHtml",
        "StringEscapeUtils.escapeHtml3",
        "StringEscapeUtils.escapeHtml4",
        "StringEscapeUtils.escapeXml10",
        "StringEscapeUtils.escapeXml11",
        "HtmlUtils.htmlEscape",
        "HtmlUtils.htmlEscapeDecimal",
        "HtmlUtils.htmlEscapeHex",
    ];
    TaintSpec {
        sources: java_taint_sources(),
        sinks: vec![NodeMatcher::TypedReceiverCall {
            receiver_types: strings(&["PrintWriter", "JspWriter", "ServletOutputStream"]),
            receiver_hints: strings(&["getwriter()", "getoutputstream()"]),
            methods: strings(&["print", "println", "write", "printf", "format", "append"]),
            arg_indices: vec![],
            fixed_program_safe: false,
            description: D_XSS_WRITER.into(),
        }],
        sanitizers: html_encoders
            .iter()
            .map(|c| NodeMatcher::Call {
                canonical: (*c).into(),
                description: format!("{c}()"),
            })
            .collect(),
    }
}

pub(super) fn open_redirect_spec() -> TaintSpec {
    let response_types = ["HttpServletResponse", "HttpServletResponseWrapper"];
    let header_types = [
        "HttpServletResponse",
        "HttpServletResponseWrapper",
        "HttpHeaders",
        "BodyBuilder",
        "HeadersBuilder",
        "ResponseEntity",
    ];
    TaintSpec {
        sources: java_taint_sources(),
        sinks: vec![
            NodeMatcher::TypedReceiverCall {
                receiver_types: strings(&response_types),
                receiver_hints: strings(&["response", "resp"]),
                methods: strings(&["sendRedirect"]),
                arg_indices: vec![0],
                fixed_program_safe: false,
                description: D_SEND_REDIRECT.into(),
            },
            NodeMatcher::TypedConstructorSink {
                type_names: strings(&["RedirectView"]),
                arg_indices: vec![0],
                fixed_program_safe: false,
                description: D_REDIRECT_VIEW.into(),
            },
            NodeMatcher::TypedConstructorSink {
                type_names: strings(&["ModelAndView"]),
                arg_indices: vec![0],
                fixed_program_safe: false,
                description: D_MODEL_AND_VIEW.into(),
            },
            NodeMatcher::TypedReceiverCall {
                receiver_types: strings(&header_types),
                receiver_hints: strings(&["response", "resp", "headers", "responseentity"]),
                methods: strings(&["header", "setHeader", "addHeader", "add", "set"]),
                arg_indices: vec![1],
                fixed_program_safe: false,
                description: D_LOCATION_HEADER.into(),
            },
            NodeMatcher::TypedReceiverCall {
                receiver_types: strings(&["HttpHeaders", "BodyBuilder", "ResponseEntity"]),
                receiver_hints: strings(&["responseentity", "headers"]),
                methods: strings(&["location", "setLocation", "created"]),
                arg_indices: vec![0],
                fixed_program_safe: false,
                description: D_LOCATION_SETTER.into(),
            },
            NodeMatcher::Call {
                canonical: RETURN_REDIRECT_SINK.into(),
                description: D_RETURN_REDIRECT.into(),
            },
        ],
        sanitizers: vec![],
    }
}

// ─── Hook called for every typed sink that matched with a tainted argument ─

/// Whether a typed sink that matched shape and taint is still a finding.
pub(super) fn sink_allowed(
    node: Node<'_>,
    source: &str,
    spec: &TaintSpec,
    state: &TaintState,
    description: &str,
    args: Node<'_>,
) -> bool {
    if description.contains(XXE_MARK) {
        return xxe_unhardened(node, source);
    }
    if description == D_XSS_WRITER {
        return writer_is_response(node, source);
    }
    match description {
        D_SEND_REDIRECT | D_REDIRECT_VIEW | D_LOCATION_SETTER => {}
        D_MODEL_AND_VIEW => {
            let first = {
                let mut c = args.walk();
                let first = args.named_children(&mut c).next();
                first
            };
            if !first.is_some_and(|a| starts_with_redirect(a, source)) {
                return false;
            }
        }
        D_LOCATION_HEADER => {
            let first = {
                let mut c = args.walk();
                let first = args.named_children(&mut c).next();
                first
            };
            if !first.is_some_and(|a| is_location_name(node_text(a, source))) {
                return false;
            }
        }
        _ => return true,
    }
    !allow_list_guards(node, args, source, spec, state)
}

fn is_location_name(text: &str) -> bool {
    let t = text.trim_matches('"').to_ascii_lowercase();
    t == "location" || text.ends_with("LOCATION")
}

// ─── Return of a `redirect:` view ─────────────────────────────────────────

pub(super) fn check_return_redirect(
    node: Node<'_>,
    source: &str,
    spec: &TaintSpec,
    policy: Option<&LabelPolicy>,
    state: &TaintState,
    out: &mut Vec<TaintFinding>,
) {
    let Some(description) = spec.sinks.iter().find_map(|m| match m {
        NodeMatcher::Call {
            canonical,
            description,
        } if canonical == RETURN_REDIRECT_SINK => Some(description),
        _ => None,
    }) else {
        return;
    };
    let mut c = node.walk();
    let Some(expr) = node.named_children(&mut c).next() else {
        return;
    };
    if !starts_with_redirect(expr, source) {
        return;
    }
    let Some(info) = expression_taint(expr, source, spec, policy, state) else {
        return;
    };
    if allow_list_guards(node, expr, source, spec, state) {
        return;
    }
    out.push(taint_finding_for_node(node, info, description.clone()));
}

/// True when the leftmost operand of a string expression is a literal that
/// begins with the Spring `redirect:` view prefix.
fn starts_with_redirect(expr: Node<'_>, source: &str) -> bool {
    match expr.kind() {
        "string_literal" => node_text(expr, source).starts_with("\"redirect:"),
        "binary_expression" => expr
            .child_by_field_name("left")
            .is_some_and(|l| starts_with_redirect(l, source)),
        "parenthesized_expression" => expr
            .named_child(0)
            .is_some_and(|i| starts_with_redirect(i, source)),
        "method_invocation" => match call_method_name(expr, source) {
            Some("format") => call_arguments(expr)
                .and_then(|a| a.named_child(0))
                .is_some_and(|f| starts_with_redirect(f, source)),
            Some("concat") => expr
                .child_by_field_name("object")
                .is_some_and(|o| starts_with_redirect(o, source)),
            _ => false,
        },
        _ => false,
    }
}

// ─── Reflected XSS: the writer must be the response's ─────────────────────

/// `PrintWriter` is also how files and logs are written. A receiver variable
/// whose local initializer is known and is not the response writer or output
/// stream is not an XSS sink. Unknown provenance (parameter, field, chain)
/// stays a sink.
fn writer_is_response(node: Node<'_>, source: &str) -> bool {
    let Some(receiver) = node.child_by_field_name("object") else {
        return true;
    };
    if receiver.kind() != "identifier" {
        return true;
    }
    match local_initializer(receiver, node_text(receiver, source), source) {
        Some(init) => {
            let t = node_text(init, source).to_ascii_lowercase();
            t.contains("getwriter") || t.contains("getoutputstream")
        }
        None => true,
    }
}

// ─── Dominance helpers ────────────────────────────────────────────────────

fn is_conditional_construct(n: Node<'_>, source: &str) -> bool {
    match n.kind() {
        "if_statement"
        | "for_statement"
        | "enhanced_for_statement"
        | "while_statement"
        | "do_statement"
        | "switch_expression"
        | "switch_statement"
        | "switch_block_statement_group"
        | "switch_rule"
        | "ternary_expression"
        | "try_statement"
        | "try_with_resources_statement"
        | "catch_clause"
        | "finally_clause"
        | "lambda_expression"
        | "class_body" => true,
        "binary_expression" => n
            .child_by_field_name("operator")
            .is_some_and(|o| matches!(node_text(o, source), "&&" | "||")),
        _ => false,
    }
}

/// Whether every `catch` of `try_node` ends in `return` or `throw`, so
/// reaching the code after the `try` means its body ran to completion.
fn catches_all_exit(try_node: Node<'_>) -> bool {
    let mut c = try_node.walk();
    let catches: Vec<Node<'_>> = try_node
        .children(&mut c)
        .filter(|n| n.kind() == "catch_clause")
        .collect();
    catches
        .iter()
        .all(|cc| cc.child_by_field_name("body").is_some_and(block_exits))
}

/// The conditional constructs around `node` below `scope`, each paired with
/// the child that contains `node`. A guard in the body of a `try` whose
/// handlers all exit does not make the code after the `try` conditional.
fn conditional_path(
    node: Node<'_>,
    scope: Node<'_>,
    source: &str,
    is_guard: bool,
) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut child = node;
    while let Some(parent) = child.parent() {
        if parent.id() == scope.id() {
            break;
        }
        if is_conditional_construct(parent, source) {
            let transparent_try = is_guard
                && matches!(
                    parent.kind(),
                    "try_statement" | "try_with_resources_statement"
                )
                && parent
                    .child_by_field_name("body")
                    .is_some_and(|b| b.id() == child.id())
                && catches_all_exit(parent);
            if !transparent_try {
                out.push((parent.id(), child.id()));
            }
        }
        child = parent;
    }
    out
}

/// `guard` runs on every path to `sink`: it ends before the sink starts and
/// sits in no conditional construct the sink is not also in, on the same
/// branch.
fn dominates(guard: Node<'_>, sink: Node<'_>, scope: Node<'_>, source: &str) -> bool {
    if guard.end_byte() > sink.start_byte() {
        return false;
    }
    let sink_path = conditional_path(sink, scope, source, false);
    conditional_path(guard, scope, source, true)
        .iter()
        .all(|c| sink_path.contains(c))
}

fn walk_all<'t>(node: Node<'t>, f: &mut dyn FnMut(Node<'t>)) {
    f(node);
    let mut c = node.walk();
    for child in node.children(&mut c) {
        walk_all(child, f);
    }
}

fn block_exits(block: Node<'_>) -> bool {
    let last = if block.kind() == "block" {
        let mut c = block.walk();
        let last = block.named_children(&mut c).last();
        last
    } else {
        Some(block)
    };
    last.is_some_and(|l| matches!(l.kind(), "return_statement" | "throw_statement"))
}

/// The initializer of the local `name` visible at `use_site`: declared with a
/// value in an enclosing block before the use, and never reassigned in the
/// enclosing method.
fn local_initializer<'a>(use_site: Node<'a>, name: &str, source: &str) -> Option<Node<'a>> {
    let scope = enclosing_scope(use_site)?;
    let mut found = None;
    let mut up = use_site.parent();
    while let Some(block) = up {
        if matches!(block.kind(), "block" | "constructor_body") {
            let mut c = block.walk();
            for stmt in block.named_children(&mut c) {
                if stmt.start_byte() >= use_site.start_byte() {
                    break;
                }
                if stmt.kind() != "local_variable_declaration" {
                    continue;
                }
                let mut d = stmt.walk();
                for decl in stmt.children(&mut d) {
                    if decl.kind() == "variable_declarator"
                        && decl
                            .child_by_field_name("name")
                            .is_some_and(|n| node_text(n, source) == name)
                    {
                        found = decl.child_by_field_name("value");
                    }
                }
            }
            if found.is_some() {
                break;
            }
        }
        if block.id() == scope.id() {
            break;
        }
        up = block.parent();
    }
    let init = found?;
    let mut reassigned = false;
    walk_all(scope, &mut |n| {
        if n.kind() == "assignment_expression"
            && n.child_by_field_name("left")
                .is_some_and(|l| node_text(l, source) == name)
        {
            reassigned = true;
        }
    });
    (!reassigned).then_some(init)
}

// ─── XXE: per-factory hardening ───────────────────────────────────────────

const DERIVED_FROM_FACTORY: &[&str] = &[
    "newDocumentBuilder",
    "newSAXParser",
    "getXMLReader",
    "newTransformer",
    "newTemplates",
    "newSchema",
    "newValidator",
    "newSAXTransformerHandler",
];

/// Walk from a parser object back to the `...Factory.newInstance()` that made
/// it, collecting every local variable on the way (factory, parser, schema).
/// False when the origin is not a local creation: a parameter, a field or a
/// helper's return value cannot be judged here.
fn resolve_factory_chain(expr: Node<'_>, source: &str, names: &mut Vec<String>, depth: u8) -> bool {
    if depth > 8 {
        return false;
    }
    match expr.kind() {
        "parenthesized_expression" => expr
            .named_child(0)
            .is_some_and(|i| resolve_factory_chain(i, source, names, depth + 1)),
        "cast_expression" => expr
            .child_by_field_name("value")
            .is_some_and(|i| resolve_factory_chain(i, source, names, depth + 1)),
        "method_invocation" => {
            let Some(method) = call_method_name(expr, source) else {
                return false;
            };
            let receiver = expr.child_by_field_name("object");
            let receiver_text = receiver.map(|r| node_text(r, source)).unwrap_or("");
            let last = receiver_text.rsplit('.').next().unwrap_or("");
            if matches!(method, "newInstance" | "newDefaultInstance" | "newFactory")
                && last.ends_with("Factory")
            {
                return true;
            }
            if method == "createXMLReader" && last == "XMLReaderFactory" {
                return true;
            }
            if DERIVED_FROM_FACTORY.contains(&method) {
                return receiver
                    .is_some_and(|r| resolve_factory_chain(r, source, names, depth + 1));
            }
            false
        }
        "identifier" => {
            let name = node_text(expr, source);
            let Some(init) = local_initializer(expr, name, source) else {
                return false;
            };
            names.push(name.to_string());
            resolve_factory_chain(init, source, names, depth + 1)
        }
        _ => false,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Hardening {
    /// One setting that closes external entities and DTD loading on its own.
    Full,
    General,
    Parameter,
}

fn literal_arg<'a>(args: &[Node<'_>], i: usize, source: &'a str) -> &'a str {
    args.get(i).map_or("", |n| node_text(*n, source))
}

fn classify_hardening(call: Node<'_>, source: &str) -> Option<Hardening> {
    let method = call_method_name(call, source)?;
    if !matches!(method, "setFeature" | "setProperty" | "setAttribute") {
        return None;
    }
    let args = call_arguments(call)?;
    let mut c = args.walk();
    let list: Vec<Node<'_>> = args.named_children(&mut c).collect();
    let key = literal_arg(&list, 0, source);
    let value = literal_arg(&list, 1, source);
    let has = |s: &str| key.contains(s);
    match (method, value) {
        ("setFeature", "true") => {
            if has("disallow-doctype-decl")
                || has("feature/secure-processing")
                || has("FEATURE_SECURE_PROCESSING")
            {
                return Some(Hardening::Full);
            }
        }
        ("setFeature", "false") => {
            if has("external-general-entities") {
                return Some(Hardening::General);
            }
            if has("external-parameter-entities") {
                return Some(Hardening::Parameter);
            }
        }
        ("setProperty" | "setAttribute", "\"\"") => {
            if has("ACCESS_EXTERNAL_DTD") || has("accessExternalDTD") {
                return Some(Hardening::Full);
            }
        }
        ("setProperty", "false") => {
            if has("SUPPORT_DTD")
                || has("supportDTD")
                || has("IS_SUPPORTING_EXTERNAL_ENTITIES")
                || has("isSupportingExternalEntities")
            {
                return Some(Hardening::Full);
            }
        }
        // `setFeature(FEATURE_SECURE_PROCESSING, true)` is also spelled
        // `setProperty` on none of the JAXP factories, so nothing else counts.
        _ => {}
    }
    None
}

/// True when the sink's parser traces back to a locally created factory and
/// no hardening on any object of that chain dominates the sink.
fn xxe_unhardened(sink: Node<'_>, source: &str) -> bool {
    let Some(receiver) = sink.child_by_field_name("object") else {
        return false;
    };
    let mut names = Vec::new();
    if !resolve_factory_chain(receiver, source, &mut names, 0) {
        return false;
    }
    let Some(scope) = enclosing_scope(sink) else {
        return false;
    };
    let mut seen = Vec::new();
    walk_all(scope, &mut |n| {
        if n.kind() != "method_invocation" {
            return;
        }
        let on_chain = n
            .child_by_field_name("object")
            .is_some_and(|o| names.iter().any(|name| node_text(o, source) == name));
        if !on_chain || !dominates(n, sink, scope, source) {
            return;
        }
        if let Some(kind) = classify_hardening(n, source) {
            seen.push(kind);
        }
    });
    let hardened = seen.contains(&Hardening::Full)
        || (seen.contains(&Hardening::General) && seen.contains(&Hardening::Parameter));
    !hardened
}

// ─── Open redirect: dominating allow-list check ───────────────────────────

const ALLOW_LIST_NAME_HINTS: &[&str] = &[
    "allow",
    "whitelist",
    "permit",
    "trusted",
    "approved",
    "valid",
];

fn is_allow_list_receiver(receiver: Node<'_>, source: &str) -> bool {
    let text = node_text(receiver, source);
    let lower = text.to_ascii_lowercase();
    if ["set.of(", "list.of(", "arrays.aslist(", "immutableset.of("]
        .iter()
        .any(|p| lower.starts_with(p))
    {
        return true;
    }
    let last = lower
        .trim_end_matches("()")
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_string();
    ALLOW_LIST_NAME_HINTS.iter().any(|h| last.contains(h))
}

/// Whether `cond == truth` implies `allow-list.contains(name)`.
fn implies_allowed(cond: Node<'_>, name: &str, truth: bool, source: &str) -> bool {
    match cond.kind() {
        "parenthesized_expression" => cond
            .named_child(0)
            .is_some_and(|i| implies_allowed(i, name, truth, source)),
        "unary_expression" => {
            let is_not = cond
                .child_by_field_name("operator")
                .is_some_and(|o| node_text(o, source) == "!");
            is_not
                && cond
                    .child_by_field_name("operand")
                    .is_some_and(|i| implies_allowed(i, name, !truth, source))
        }
        "binary_expression" => {
            let op = cond
                .child_by_field_name("operator")
                .map_or("", |o| node_text(o, source));
            let (Some(l), Some(r)) = (
                cond.child_by_field_name("left"),
                cond.child_by_field_name("right"),
            ) else {
                return false;
            };
            match (op, truth) {
                ("&&", true) | ("||", false) => {
                    implies_allowed(l, name, truth, source)
                        || implies_allowed(r, name, truth, source)
                }
                _ => false,
            }
        }
        "method_invocation" => {
            truth
                && matches!(
                    call_method_name(cond, source),
                    Some("contains" | "containsKey")
                )
                && cond
                    .child_by_field_name("object")
                    .is_some_and(|o| is_allow_list_receiver(o, source))
                && call_arguments(cond)
                    .and_then(|a| a.named_child(0))
                    .is_some_and(|a| node_text(a, source) == name)
        }
        _ => false,
    }
}

fn assigned_between(scope: Node<'_>, name: &str, from: usize, to: usize, source: &str) -> bool {
    let mut hit = false;
    walk_all(scope, &mut |n| {
        if n.kind() == "assignment_expression"
            && n.start_byte() >= from
            && n.start_byte() < to
            && n.child_by_field_name("left")
                .is_some_and(|l| node_text(l, source) == name)
        {
            hit = true;
        }
    });
    hit
}

/// Collect the identifiers that carry taint into `expr`. False when taint
/// also arrives some other way (a source call, a ternary, ...), which no
/// check on a variable can cover.
fn tainted_names(
    expr: Node<'_>,
    source: &str,
    spec: &TaintSpec,
    state: &TaintState,
    out: &mut Vec<String>,
) -> bool {
    if expression_taint(expr, source, spec, None, state).is_none() {
        return true;
    }
    match expr.kind() {
        "identifier" => {
            out.push(node_text(expr, source).to_string());
            true
        }
        "binary_expression"
        | "parenthesized_expression"
        | "argument_list"
        | "object_creation_expression"
        | "method_invocation" => {
            if classify_source_expr(expr, source, spec).is_some() {
                return false;
            }
            let name_id = expr.child_by_field_name("name").map(|n| n.id());
            let mut c = expr.walk();
            let children: Vec<Node<'_>> = expr.named_children(&mut c).collect();
            children
                .into_iter()
                .filter(|ch| Some(ch.id()) != name_id)
                .all(|ch| tainted_names(ch, source, spec, state, out))
        }
        _ => false,
    }
}

/// True when every tainted variable reaching `args` is covered by an
/// allow-list check that dominates `sink`.
fn allow_list_guards(
    sink: Node<'_>,
    args: Node<'_>,
    source: &str,
    spec: &TaintSpec,
    state: &TaintState,
) -> bool {
    let mut names = Vec::new();
    if !tainted_names(args, source, spec, state, &mut names) || names.is_empty() {
        return false;
    }
    let Some(scope) = enclosing_scope(sink) else {
        return false;
    };
    names
        .iter()
        .all(|name| name_is_checked(sink, scope, name, source))
}

fn name_is_checked(sink: Node<'_>, scope: Node<'_>, name: &str, source: &str) -> bool {
    // `if (allowed.contains(name)) { ...sink... }`
    let mut up = sink.parent();
    let mut child = sink;
    while let Some(p) = up {
        if p.id() == scope.id() {
            break;
        }
        if p.kind() == "if_statement"
            && p.child_by_field_name("consequence")
                .is_some_and(|c| c.id() == child.id())
            && p.child_by_field_name("condition")
                .is_some_and(|c| implies_allowed(c, name, true, source))
            && !assigned_between(scope, name, p.start_byte(), sink.start_byte(), source)
        {
            return true;
        }
        child = p;
        up = p.parent();
    }
    // `if (!allowed.contains(name)) { return; }` before the sink.
    let mut found = false;
    walk_all(scope, &mut |n| {
        if found || n.kind() != "if_statement" || n.child_by_field_name("alternative").is_some() {
            return;
        }
        let exits = n
            .child_by_field_name("consequence")
            .is_some_and(block_exits);
        let negative = n
            .child_by_field_name("condition")
            .is_some_and(|c| implies_allowed(c, name, false, source));
        if exits
            && negative
            && dominates(n, sink, scope, source)
            && !assigned_between(scope, name, n.end_byte(), sink.start_byte(), source)
        {
            found = true;
        }
    });
    found
}

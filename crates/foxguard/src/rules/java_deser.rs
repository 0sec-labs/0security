//! Java deserializer rules: `java/insecure-deserializer-config` (XStream
//! without an allowlist, Jackson default typing, Kryo registration disabled,
//! Fastjson auto-type) and the recognised class filters that
//! `java/no-unsafe-deserialization` accepts. The object-tracking engine is
//! shared with the XXE rule in `java_hardening.rs`.

use std::path::Path;

use tree_sitter::Node;

use crate::rules::common::make_finding;
use crate::rules::java::collect_declared_types;
use crate::rules::java_hardening::{
    analyse_creation, assignment_target, is_conditional, Acc, Spec,
};
use crate::rules::java_primitives::{args_of, enclosing_scope, simple_name, text, walk};
use crate::rules::Rule;
use crate::{Finding, Language, Severity};

// ─── java/insecure-deserializer-config ──────────────────────────────────────

pub struct InsecureDeserializerConfig;

impl InsecureDeserializerConfig {
    fn finding(&self, node: Node, src: &str, msg: &str, confidence: f32) -> Finding {
        let mut f = make_finding(self.id(), self.severity(), self.cwe(), msg, node, src);
        f.confidence = confidence;
        f
    }
}

/// The single initialiser of local `name` under `scope`, provided nothing else
/// declares or assigns that name.
fn single_initializer<'t>(scope: Node<'t>, src: &str, name: &str) -> Option<Node<'t>> {
    let mut inits: Vec<Option<Node>> = Vec::new();
    let mut assigned = false;
    walk(scope, &mut |n| match n.kind() {
        "variable_declarator" => {
            if n.child_by_field_name("name")
                .is_some_and(|id| text(id, src) == name)
            {
                inits.push(n.child_by_field_name("value"));
            }
        }
        "assignment_expression" if assignment_target(n, src).as_deref() == Some(name) => {
            assigned = true;
        }
        _ => {}
    });
    match (inits.as_slice(), assigned) {
        ([Some(i)], false) => Some(*i),
        _ => None,
    }
}

/// True when a Jackson polymorphic type validator expression admits every
/// type: the laissez-faire validator, or a builder that allows `Object` (or an
/// empty prefix) as base type or subtype.
fn validator_is_permissive<'t>(expr: Node<'t>, src: &str, scope: Node<'t>, depth: u8) -> bool {
    let t = text(expr, src);
    if t.contains("LaissezFaireSubTypeValidator") {
        return true;
    }
    let mut permissive = false;
    walk(expr, &mut |n| {
        if n.kind() == "method_invocation"
            && n.child_by_field_name("name")
                .is_some_and(|m| matches!(text(m, src), "allowIfBaseType" | "allowIfSubType"))
        {
            if let Some(a) = args_of(n).first() {
                if matches!(
                    text(*a, src),
                    "Object.class" | "java.lang.Object.class" | "\"\"" | "\"java\"" | "\"java.\""
                ) {
                    permissive = true;
                }
            }
        }
    });
    if permissive {
        return true;
    }
    if expr.kind() == "identifier" && depth < 2 {
        if let Some(init) = single_initializer(scope, src, t) {
            return validator_is_permissive(init, src, scope, depth + 1);
        }
    }
    false
}

impl Rule for InsecureDeserializerConfig {
    fn id(&self) -> &str {
        "java/insecure-deserializer-config"
    }
    fn severity(&self) -> Severity {
        Severity::High
    }
    fn cwe(&self) -> Option<&str> {
        Some("CWE-502")
    }
    fn description(&self) -> &str {
        "Deserializer configured to instantiate arbitrary types (XStream without an allowlist, Jackson default typing, Kryo without registration, Fastjson auto-type)"
    }
    fn language(&self) -> Language {
        Language::Java
    }
    fn applies_to_path(&self, path: &Path) -> bool {
        path.extension().is_some_and(|e| e == "java")
    }
    fn check(&self, source: &str, tree: &tree_sitter::Tree) -> Vec<Finding> {
        let src = source;
        let root = tree.root_node();
        let types = collect_declared_types(root, src);
        let mut findings = Vec::new();

        let xstream_spec = Spec {
            derive: &[],
            uses: &["fromXML", "createObjectInputStream"],
            configure: &[
                "allowTypes",
                "allowTypeHierarchy",
                "allowTypesByWildcard",
                "allowTypesByRegExp",
                "addPermission",
                "denyTypes",
                "denyTypeHierarchy",
                "denyTypesByWildcard",
                "denyTypesByRegExp",
                "denyPermission",
            ],
        };

        walk(root, &mut |node| match node.kind() {
            "object_creation_expression" => {
                let Some(ty) = node.child_by_field_name("type") else {
                    return;
                };
                if simple_name(text(ty, src)) != "XStream" {
                    return;
                }
                let mut acc = Acc::new();
                if !analyse_creation(node, src, root, &xstream_spec, &mut acc) {
                    return;
                }
                let f = &acc.facts;
                if f.allow {
                    return;
                }
                let used = !acc.used.is_empty();
                if !used && !acc.returned && !f.unknown {
                    return;
                }
                let (confidence, tail) = if f.unknown || !used {
                    (
                        0.4,
                        " (an allowlist may be added in code this rule cannot see)",
                    )
                } else if f.deny {
                    (0.45, " (a denylist is not an allowlist)")
                } else {
                    (0.6, "")
                };
                findings.push(self.finding(
                    node,
                    src,
                    &format!(
                        "XStream is used to read XML without an allowlist (allowTypes, allowTypeHierarchy, addPermission or setupDefaultSecurity): crafted XML can instantiate arbitrary classes. Releases before 1.4.18 allow everything by default{tail}"
                    ),
                    confidence,
                ));
            }
            "method_invocation" => {
                let Some(name_node) = node.child_by_field_name("name") else {
                    return;
                };
                let args = args_of(node);
                match text(name_node, src) {
                    "enableDefaultTyping" => findings.push(self.finding(
                        node,
                        src,
                        "Jackson enableDefaultTyping() makes the mapper honour class names in the input for broad type sets (a gadget-chain deserialization risk); use activateDefaultTyping with a restrictive PolymorphicTypeValidator, or typed @JsonSubTypes",
                        0.8,
                    )),
                    "activateDefaultTyping" | "activateDefaultTypingAsProperty" => {
                        let scope = enclosing_scope(node);
                        if args
                            .first()
                            .is_some_and(|v| validator_is_permissive(*v, src, scope, 0))
                        {
                            findings.push(self.finding(
                                node,
                                src,
                                "Jackson activateDefaultTyping() with a validator that allows every type (LaissezFaireSubTypeValidator or allowIfBaseType/allowIfSubType of Object): restrict it to the packages you expect",
                                0.8,
                            ));
                        }
                    }
                    "setRegistrationRequired" => {
                        let false_arg = args.first().is_some_and(|a| text(*a, src) == "false");
                        let on_kryo = node.child_by_field_name("object").is_some_and(|o| {
                            let ot = text(o, src);
                            ot.to_ascii_lowercase().contains("kryo")
                                || types.get(ot).is_some_and(|t| t == "Kryo")
                        });
                        if false_arg && on_kryo {
                            findings.push(self.finding(
                                node,
                                src,
                                "Kryo setRegistrationRequired(false) lets the input pick any class to instantiate; keep registration required and register the expected classes",
                                0.8,
                            ));
                        }
                    }
                    "setAutoTypeSupport" if args.first().is_some_and(|a| text(*a, src) == "true") => {
                        findings.push(self.finding(
                            node,
                            src,
                            "Fastjson setAutoTypeSupport(true) lets the input select the class to instantiate; leave it off or restrict it with addAccept",
                            0.8,
                        ));
                    }
                    _ => {}
                }
            }
            _ => {}
        });
        findings
    }
}

// ─── Recognised filters (used by java/no-unsafe-deserialization) ────────────

fn class_overrides_resolve_class_with_check(class: Node, src: &str) -> bool {
    let mut ok = false;
    walk(class, &mut |n| {
        if n.kind() == "method_declaration"
            && n.child_by_field_name("name")
                .is_some_and(|m| matches!(text(m, src), "resolveClass" | "resolveProxyClass"))
        {
            let mut has_throw = false;
            walk(n, &mut |c| {
                if c.kind() == "throw_statement" {
                    has_throw = true;
                }
            });
            ok |= has_throw;
        }
    });
    ok
}

/// A class declared in this file that extends `ObjectInputStream`.
pub(crate) fn is_same_file_ois_subclass(root: Node, src: &str, name: &str) -> bool {
    let mut ok = false;
    walk(root, &mut |n| {
        if n.kind() == "class_declaration"
            && n.child_by_field_name("name")
                .is_some_and(|c| text(c, src) == name)
            && n.child_by_field_name("superclass")
                .is_some_and(|s| text(s, src).contains("ObjectInputStream"))
        {
            ok = true;
        }
    });
    ok
}

fn same_file_class_with_resolve_check(root: Node, src: &str, name: &str) -> bool {
    let mut ok = false;
    walk(root, &mut |n| {
        if n.kind() == "class_declaration"
            && n.child_by_field_name("name")
                .is_some_and(|c| text(c, src) == name)
            && n.child_by_field_name("superclass")
                .is_some_and(|s| text(s, src).contains("ObjectInputStream"))
            && class_overrides_resolve_class_with_check(n, src)
        {
            ok = true;
        }
    });
    ok
}

/// An expression that creates a stream whose class resolution is checked: a
/// same-file subclass overriding `resolveClass` with a `throw`, an anonymous
/// subclass doing so, or a commons-io `ValidatingObjectInputStream` that has
/// `accept(...)` in its chain.
fn creation_is_filtered(expr: Node, src: &str, root: Node) -> bool {
    let mut cur = expr;
    loop {
        match cur.kind() {
            "parenthesized_expression" => match cur.named_child(0) {
                Some(n) => cur = n,
                None => return false,
            },
            "method_invocation" => {
                let name = cur
                    .child_by_field_name("name")
                    .map(|n| text(n, src))
                    .unwrap_or("");
                let Some(object) = cur.child_by_field_name("object") else {
                    return false;
                };
                if name != "accept" {
                    cur = object;
                    continue;
                }
                // `new ValidatingObjectInputStream(..).accept(..)[.accept(..)]`
                let mut base = Some(object);
                while let Some(b) = base {
                    if b.kind() == "object_creation_expression" {
                        return b.child_by_field_name("type").is_some_and(|t| {
                            simple_name(text(t, src)) == "ValidatingObjectInputStream"
                        });
                    }
                    base = if b.kind() == "method_invocation" {
                        b.child_by_field_name("object")
                    } else {
                        None
                    };
                }
                return false;
            }
            "object_creation_expression" => {
                if cur.child_by_field_name("type").is_some_and(|t| {
                    same_file_class_with_resolve_check(root, src, simple_name(text(t, src)))
                }) {
                    return true;
                }
                let mut cursor = cur.walk();
                let anonymous_check = cur.named_children(&mut cursor).any(|c| {
                    c.kind() == "class_body" && class_overrides_resolve_class_with_check(c, src)
                });
                return anonymous_check;
            }
            _ => return false,
        }
    }
}

/// A `setObjectInputFilter` argument that provably restricts classes: a
/// `createFilter` pattern literal that ends in the reject-all fallback `!*`.
/// `"*"` or a bare allow list leaves every other class allowed, and a lambda,
/// variable or call cannot be read, so none of those is trusted.
fn filter_arg_restricts(arg: Node, src: &str) -> bool {
    arg.kind() == "method_invocation"
        && arg
            .child_by_field_name("name")
            .is_some_and(|n| text(n, src) == "createFilter")
        && args_of(arg)
            .first()
            .filter(|a| a.kind() == "string_literal")
            .is_some_and(|lit| {
                text(*lit, src)
                    .trim_matches('"')
                    .split(';')
                    .next_back()
                    .is_some_and(|last| last.trim() == "!*")
            })
}

fn filter_call_before(scope: Node, src: &str, name: &str, read: Node, validating: bool) -> bool {
    let mut ok = false;
    walk(scope, &mut |n| {
        if n.kind() != "method_invocation"
            || n.start_byte() >= read.start_byte()
            || n.child_by_field_name("object")
                .is_none_or(|o| text(o, src) != name)
        {
            return;
        }
        let m = n
            .child_by_field_name("name")
            .map(|x| text(x, src))
            .unwrap_or("");
        let args = args_of(n);
        if !is_conditional(n, scope)
            && ((m == "setObjectInputFilter"
                && args.first().is_some_and(|a| filter_arg_restricts(*a, src)))
                || (validating && m == "accept"))
        {
            ok = true;
        }
    });
    ok
}

/// True when the receiver of a `readObject()` call is an `ObjectInputStream`
/// whose classes are allowlisted: created by a checking subclass, given a
/// non-null `setObjectInputFilter(..)` before the read, or a
/// `ValidatingObjectInputStream` with an `accept(..)` before the read.
pub(crate) fn ois_receiver_is_filtered(call: Node, src: &str, root: Node) -> bool {
    let Some(obj) = call.child_by_field_name("object") else {
        return false;
    };
    if creation_is_filtered(obj, src, root) {
        return true;
    }
    if obj.kind() != "identifier" {
        return false;
    }
    let name = text(obj, src);
    let scope = enclosing_scope(call);
    if single_initializer(scope, src, name).is_some_and(|i| creation_is_filtered(i, src, root)) {
        return true;
    }
    // `accept(..)` is an allowlist only on a commons-io validating stream.
    let validating = collect_declared_types(root, src)
        .get(name)
        .is_some_and(|t| t == "ValidatingObjectInputStream")
        || single_initializer(scope, src, name).is_some_and(|i| {
            i.kind() == "object_creation_expression"
                && i.child_by_field_name("type")
                    .is_some_and(|t| simple_name(text(t, src)) == "ValidatingObjectInputStream")
        });
    filter_call_before(scope, src, name, call, validating)
}

/// True when a `Yaml` receiver is built with a `SafeConstructor`: either the
/// creation expression itself or the single local initialiser it came from.
pub(crate) fn yaml_receiver_is_safe(call: Node, src: &str) -> bool {
    fn safe_creation(e: Node, src: &str) -> bool {
        e.kind() == "object_creation_expression"
            && e.child_by_field_name("type")
                .is_some_and(|t| simple_name(text(t, src)) == "Yaml")
            && args_of(e).first().is_some_and(|a| {
                a.kind() == "object_creation_expression"
                    && a.child_by_field_name("type")
                        .is_some_and(|t| simple_name(text(t, src)) == "SafeConstructor")
            })
    }
    let Some(obj) = call.child_by_field_name("object") else {
        return false;
    };
    if safe_creation(obj, src) {
        return true;
    }
    obj.kind() == "identifier"
        && single_initializer(enclosing_scope(call), src, text(obj, src))
            .is_some_and(|i| safe_creation(i, src))
}

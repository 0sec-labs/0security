//! Scope-aware lookup of a variable's declared type at one use site, so a same-named local in
//! another method cannot overwrite the type seen here. See `docs/precision.md`.

use tree_sitter::Node;

use crate::rules::common::walk_tree;
use crate::rules::java::type_text_base;

fn txt<'s>(n: Node, src: &'s str) -> &'s str {
    &src[n.byte_range()]
}

/// A declaration (`T a = .., b;`) that declares `name`: the declared base type.
fn in_declaration(decl: Node, name: &str, src: &str) -> Option<String> {
    let ty = decl.child_by_field_name("type")?;
    let mut c = decl.walk();
    let found = decl.children(&mut c).any(|child| {
        child.kind() == "variable_declarator"
            && child
                .child_by_field_name("name")
                .is_some_and(|n| txt(n, src) == name)
    });
    found.then(|| type_text_base(txt(ty, src)))
}

/// A parameter-like node (`formal_parameter`, enhanced `for`, resource) with a `name` field.
fn in_parameter(p: Node, name: &str, src: &str) -> Option<String> {
    let n = p.child_by_field_name("name")?;
    if txt(n, src) != name {
        return None;
    }
    Some(
        p.child_by_field_name("type")
            .map(|t| type_text_base(txt(t, src)))
            .unwrap_or_else(|| "?".to_string()),
    )
}

fn in_block(block: Node, before: Node, name: &str, src: &str) -> Option<String> {
    let mut c = block.walk();
    let mut hit = None;
    for child in block.children(&mut c) {
        if child.end_byte() > before.start_byte() {
            break;
        }
        if child.kind() == "local_variable_declaration" {
            if let Some(t) = in_declaration(child, name, src) {
                hit = Some(t);
            }
        }
    }
    hit
}

fn in_scope_node(a: Node, prev: Node, name: &str, src: &str) -> Option<String> {
    let mut c = a.walk();
    match a.kind() {
        "block" | "constructor_body" | "switch_block_statement_group" | "switch_block" => {
            in_block(a, prev, name, src)
        }
        "method_declaration" | "constructor_declaration" => {
            let ps = a.child_by_field_name("parameters")?;
            let mut c2 = ps.walk();
            let found = ps
                .children(&mut c2)
                .filter(|p| matches!(p.kind(), "formal_parameter" | "spread_parameter"))
                .find_map(|p| in_parameter(p, name, src));
            found
        }
        "lambda_expression" => {
            let ps = a.child_by_field_name("parameters")?;
            if ps.kind() == "identifier" {
                return (txt(ps, src) == name).then(String::new);
            }
            let mut c2 = ps.walk();
            let found = ps.children(&mut c2).find_map(|p| match p.kind() {
                "identifier" => (txt(p, src) == name).then(String::new),
                "formal_parameter" | "spread_parameter" => in_parameter(p, name, src),
                _ => None,
            });
            found
        }
        "for_statement" => a
            .children_by_field_name("init", &mut c)
            .filter(|i| i.kind() == "local_variable_declaration")
            .find_map(|i| in_declaration(i, name, src)),
        "enhanced_for_statement" => in_parameter(a, name, src),
        "catch_clause" => a
            .children(&mut c)
            .find(|p| p.kind() == "catch_formal_parameter")
            .and_then(|p| p.child_by_field_name("name"))
            .filter(|n| txt(*n, src) == name)
            .map(|_| String::new()),
        "try_with_resources_statement" => {
            let res: Vec<Node> = a
                .children_by_field_name("resources", &mut c)
                .flat_map(|r| {
                    let mut c2 = r.walk();
                    r.children(&mut c2).collect::<Vec<_>>()
                })
                .collect();
            res.into_iter().find_map(|r| in_parameter(r, name, src))
        }
        "class_body" => a
            .children(&mut c)
            .filter(|f| f.kind() == "field_declaration")
            .find_map(|f| in_declaration(f, name, src)),
        _ => None,
    }
}

/// The base type of the variable `name` as declared at `at`: the innermost enclosing
/// declaration (a local before the use, a parameter, loop or catch variable, a resource, a
/// field). A lambda or catch parameter gives `""`. When no declaration is in scope (an inherited
/// field), a file-wide type is used only when every declaration of the name agrees.
pub(crate) fn declared_type_at(at: Node, name: &str, src: &str) -> Option<String> {
    let mut prev = at;
    let mut cur = at.parent();
    while let Some(a) = cur {
        if let Some(t) = in_scope_node(a, prev, name, src) {
            return Some(t);
        }
        prev = a;
        cur = a.parent();
    }
    let mut types: Vec<String> = Vec::new();
    let mut root = at;
    while let Some(p) = root.parent() {
        root = p;
    }
    walk_tree(root, src, &mut |n, s| {
        let t = match n.kind() {
            "local_variable_declaration" | "field_declaration" => in_declaration(n, name, s),
            "formal_parameter" | "spread_parameter" => in_parameter(n, name, s),
            _ => None,
        };
        if let Some(t) = t {
            if !types.contains(&t) {
                types.push(t);
            }
        }
    });
    match types.as_slice() {
        [one] => Some(one.clone()),
        _ => None,
    }
}

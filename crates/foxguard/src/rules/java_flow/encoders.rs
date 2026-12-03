//! Which receivers of an HTML-encoder call keep the library-name trust. A qualified call such
//! as `Esc.escapeHtml(x)` is trusted only when the qualifier is a known encoder library;
//! a class of this file or project is judged by its body. See `docs/precision.md`.

use super::*;
use crate::rules::java_scope::declared_type_at;

/// Package prefixes of the encoder libraries.
const ENCODER_PACKAGES: &[&str] = &[
    "org.owasp.",
    "org.apache.commons.",
    "org.apache.taglibs.",
    "org.apache.struts",
    "org.springframework.",
    "org.unbescape.",
    "com.google.common.",
    "com.google.gwt.",
    "org.jsoup.",
    "org.apache.wicket.",
    "org.thymeleaf.",
];

/// Simple names of the encoder classes, trusted when no import or project class says otherwise.
const ENCODER_CLASSES: &[&str] = &[
    "Encode",
    "Encoder",
    "Encoders",
    "ESAPI",
    "HtmlUtils",
    "StringEscapeUtils",
    "HtmlEscape",
    "HtmlEscapers",
    "XmlEscape",
    "XmlEscapers",
    "JavaScriptUtils",
    "Entities",
];

impl<'a> Interp<'a> {
    /// Whether an encoder-named call on `obj` is trusted by its name. A call without receiver
    /// or on `this` is decided by the caller (same-file methods are judged by their body).
    pub(super) fn encoder_receiver_trusted(&self, obj: Option<Node<'a>>) -> bool {
        let Some(o) = obj else {
            return true;
        };
        if o.kind() == "this" {
            return true;
        }
        let text: String = self.text(o).split_whitespace().collect();
        let path = text.split(['(', '[']).next().unwrap_or("");
        let segs: Vec<&str> = path.split('.').filter(|s| !s.is_empty()).collect();
        let Some(ty_at) = segs
            .iter()
            .position(|s| s.starts_with(|c: char| c.is_ascii_uppercase()))
        else {
            // A variable such as `encoder`: judged by its declared type.
            return match segs.as_slice() {
                [var] if o.kind() == "identifier" => declared_type_at(o, var, self.src)
                    .is_some_and(|t| self.encoder_type_trusted("", &t)),
                _ => false,
            };
        };
        self.encoder_type_trusted(&segs[..ty_at].join("."), segs[ty_at])
    }

    fn encoder_type_trusted(&self, package: &str, simple: &str) -> bool {
        if !package.is_empty() {
            let p = format!("{package}.");
            return ENCODER_PACKAGES.iter().any(|lib| p.starts_with(lib));
        }
        if self.class_declared_in_file(simple) || self.interface_or_enum_declared_in_file(simple) {
            return false;
        }
        if let Some(index) = &self.index {
            if index.resolve_type(self.import_ctx(), simple).is_some() {
                return false;
            }
        }
        match self.import_ctx().single_import(simple) {
            Some(full) => ENCODER_PACKAGES.iter().any(|lib| full.starts_with(lib)),
            None => ENCODER_CLASSES.contains(&simple),
        }
    }
}

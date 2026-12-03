//! Fixture-driven tests for the Java XXE, reflected XSS and open redirect
//! taint rules. Each family has a vulnerable fixture (its sinks and the
//! UNSAFE TWINS of every suppression, counted exactly) and a safe fixture that
//! must stay silent for that rule.

use std::path::{Path, PathBuf};
use std::process::Command;

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

fn lines(name: &str, rule: &str) -> Vec<u64> {
    let output = Command::new(env!("CARGO_BIN_EXE_foxguard"))
        .args(["--config", "/dev/null", "-f", "json"])
        .arg(fixture(name))
        .output()
        .expect("failed to execute foxguard");
    let report: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("scan output should be JSON");
    let mut out: Vec<u64> = report["findings"]
        .as_array()
        .expect("findings array")
        .iter()
        .filter(|f| f["rule_id"].as_str() == Some(rule))
        .map(|f| f["line"].as_u64().unwrap_or(0))
        .collect();
    out.sort_unstable();
    out
}

#[test]
fn xxe_flags_every_unhardened_factory_and_each_unsafe_twin() {
    let l = lines("vulnerable_java_taint_xxe.java", "java/taint-xxe");
    assert_eq!(l.len(), 15, "{l:?}");
}

#[test]
fn xxe_ignores_hardened_untrusted_and_unresolvable_factories() {
    let l = lines("safe_java_taint_xxe.java", "java/taint-xxe");
    assert!(l.is_empty(), "{l:?}");
}

#[test]
fn xxe_taint_and_creation_rules_both_flag_the_unhardened_twin() {
    // `otherFactoryHardened` hardens a different factory: neither rule is
    // silenced by it any more.
    assert!(!lines("vulnerable_java_taint_xxe.java", "java/no-xxe").is_empty());
    assert!(!lines("vulnerable_java_taint_xxe.java", "java/taint-xxe").is_empty());
}

#[test]
fn xss_flags_every_unencoded_write_and_each_unsafe_twin() {
    let l = lines("vulnerable_java_taint_xss.java", "java/taint-xss");
    assert_eq!(l.len(), 31, "{l:?}");
}

#[test]
fn xss_ignores_encoded_constant_replaced_helper_encoded_and_file_writers() {
    let l = lines("safe_java_taint_xss.java", "java/taint-xss");
    assert!(l.is_empty(), "{l:?}");
}

#[test]
fn open_redirect_flags_every_sink_and_each_unsafe_twin() {
    let l = lines(
        "vulnerable_java_taint_redirect.java",
        "java/taint-open-redirect",
    );
    assert_eq!(l.len(), 20, "{l:?}");
}

#[test]
fn open_redirect_ignores_allow_listed_fixed_and_unrelated_values() {
    let l = lines("safe_java_taint_redirect.java", "java/taint-open-redirect");
    assert!(l.is_empty(), "{l:?}");
}

#[test]
fn yaml_load_flags_unsafe_receivers_and_skips_safe_constructor() {
    let l = lines(
        "vulnerable_java_taint_yaml.java",
        "java/taint-unsafe-deserialization",
    );
    assert_eq!(l.len(), 4, "{l:?}");
    let l = lines(
        "safe_java_taint_yaml.java",
        "java/taint-unsafe-deserialization",
    );
    assert!(l.is_empty(), "{l:?}");
}

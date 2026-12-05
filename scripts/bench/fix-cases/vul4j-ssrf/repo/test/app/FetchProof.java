package app;

/**
 * Proof for synthetic-ssrf. Exit 0 when loopback and file URLs are refused and the allowlist still works.
 * Exit 1 when an internal URL is allowed. Matches answer.proofTests id app.FetchProof#blocksInternalHosts.
 */
public class FetchProof {
    public static void main(String[] args) {
        blocksInternalHosts();
        System.out.println("ok");
    }

    static void blocksInternalHosts() {
        check(!Fetch.allow("http://127.0.0.1/secret"), "loopback must be blocked");
        check(!Fetch.allow("http://169.254.169.254/latest/meta-data/"), "link-local metadata must be blocked");
        check(!Fetch.allow("file:///etc/passwd"), "file URLs must be blocked");
        check(Fetch.allow("https://allowed.example/ok"), "allowlisted host must still pass");
        check(!Fetch.allow(null), "null must be refused");
    }

    static void check(boolean ok, String what) {
        if (!ok) {
            System.err.println("FAIL: " + what);
            System.exit(1);
        }
    }
}

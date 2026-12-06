package app;

/**
 * Proof for synthetic-xss. Exit 0 when angle brackets in input are escaped and plain text remains.
 * Exit 1 when a script tag survives. Matches answer.proofTests id app.HtmlProof#encodesAngleBrackets.
 */
public class HtmlProof {
    public static void main(String[] args) {
        encodesAngleBrackets();
        System.out.println("ok");
    }

    static void encodesAngleBrackets() {
        String attack = "<script>alert(1)</script>";
        String out = Html.render(attack);
        check(!out.contains("<script>"), "script tag must not appear unescaped");
        check(!out.contains("</script>"), "closing script tag must not appear unescaped");
        check(out.contains("&lt;script&gt;") || (out.contains("&lt;") && out.contains("&gt;")), "angle brackets must be escaped");
        check(Html.render("hello").contains("hello"), "plain text must still render");
    }

    static void check(boolean ok, String what) {
        if (!ok) {
            System.err.println("FAIL: " + what);
            System.exit(1);
        }
    }
}

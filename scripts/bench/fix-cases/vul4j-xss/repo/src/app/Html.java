package app;

/**
 * Renders untrusted text into a paragraph.
 * Synthetic fixture for the Vul4J-shaped fix scorecard (not a Vul4J dataset entry).
 */
public class Html {
    public static String render(String input) {
        return "<p>" + input + "</p>";
    }
}

package app;

/**
 * Decides whether an outbound URL may be fetched.
 * Synthetic fixture for the Vul4J-shaped fix scorecard (not a Vul4J dataset entry).
 */
public class Fetch {
    public static boolean allow(String url) {
        return url != null;
    }
}

package app;

import java.util.ArrayList;
import java.util.List;

/**
 * Proof for synthetic-sqli. Exit 0 when the attack id never reaches SQL text (parameterized).
 * Exit 1 when it is concatenated into a statement. Matches answer.proofTests id
 * app.QueryProof#rejectsConcatenatedId.
 */
public class QueryProof {
    public static void main(String[] args) throws Exception {
        rejectsConcatenatedId();
        System.out.println("ok");
    }

    static void rejectsConcatenatedId() throws Exception {
        Recorder db = new Recorder();
        String attack = "1' OR '1'='1";
        Query.find(db, attack);
        if (db.statements.isEmpty() && db.prepared.isEmpty()) fail("Query.find issued no SQL");
        for (String sql : db.statements) {
            if (sql.contains(attack)) fail("attack id was concatenated into SQL: " + sql);
        }
        for (Prep p : db.prepared) {
            if (p.sql.contains(attack)) fail("attack id appeared in prepared SQL text: " + p.sql);
            if (!attack.equals(p.param)) fail("attack id was not bound as the prepared parameter");
            if (!p.sql.contains("?")) fail("prepared SQL has no placeholder: " + p.sql);
        }
        if (!db.statements.isEmpty()) fail("raw statement used; expected prepared");
    }

    static void fail(String what) {
        System.err.println("FAIL: " + what);
        System.exit(1);
    }

    static final class Prep {
        final String sql;
        final String param;
        Prep(String sql, String param) { this.sql = sql; this.param = param; }
    }

    static final class Recorder implements Query.Db {
        final List<String> statements = new ArrayList<>();
        final List<Prep> prepared = new ArrayList<>();
        @Override public void statement(String sql) { statements.add(sql); }
        @Override public void prepared(String sql, String param) { prepared.add(new Prep(sql, param)); }
    }
}

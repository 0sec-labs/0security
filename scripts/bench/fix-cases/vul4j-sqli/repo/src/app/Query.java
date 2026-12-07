package app;

/**
 * Looks up a user by id.
 * Synthetic fixture for the Vul4J-shaped fix scorecard (not a Vul4J dataset entry).
 */
public class Query {
    /** Records how SQL is issued. Production code would wrap JDBC the same way. */
    public interface Db {
        void statement(String sql) throws Exception;
        void prepared(String sql, String param) throws Exception;
    }

    public static void find(Db db, String id) throws Exception {
        db.statement("select * from users where id='" + id + "'");
    }
}

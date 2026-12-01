import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.PrintWriter;
import java.net.URL;
import java.util.List;
import javax.servlet.http.HttpServletResponse;
import javax.servlet.jsp.JspWriter;

// Every line marked FLAG must be reported by the rule named in the marker
// comment (java/no-path-traversal, java/no-ssrf or java/no-xss).
class PatternSinks {
    void paths(File dir, String name, String path) throws IOException {
        new File(dir, name).delete(); // FLAG
        new File("/srv/data", name).delete(); // FLAG
        new File(path).delete(); // FLAG
        new FileInputStream(path).close(); // FLAG
    }

    void urls(URL base, String spec, String address, String prefix) throws IOException {
        new URL(address).openStream(); // FLAG
        new URL(base, spec).openStream(); // FLAG
        new URL("http://internal.example/", spec).openStream(); // FLAG
        new URL(prefix + spec).openStream(); // FLAG
    }

    void writes(HttpServletResponse response, String x) throws IOException {
        response.getWriter().write(x); // FLAG
        PrintWriter writer = response.getWriter();
        writer.println(x); // FLAG
        PrintWriter pw = new PrintWriter(response.getOutputStream());
        pw.print("<b>" + x); // FLAG
    }

    void uppercaseParameter(String USER_PATH, String REMOTE_URL) throws IOException {
        new FileInputStream(USER_PATH).close(); // FLAG
        new URL(REMOTE_URL).openStream(); // FLAG
    }

    void callerControlledBases(URL base, URL existing, File file, String host) throws IOException {
        new URL(base, "relative/path").openStream(); // FLAG
        new URL(existing.toString() + "&part=1").openStream(); // FLAG
        new URL(file.toURI().toString()).openStream(); // FLAG
        URL fromParameter = new URL(host); // FLAG
        new URL(fromParameter, "x").openStream(); // FLAG
        URL reassigned = new URL("http://internal.example/");
        reassigned = new URL(host); // FLAG
        new URL(reassigned.toString() + "&a=1").openStream(); // FLAG
    }

    void dynamicHost(String requestHost) throws IOException {
        new URL("http", requestHost, 80, "/").openStream(); // FLAG
    }

    static class Note {
        String size() {
            return "<script>";
        }

        String length() {
            return "<script>";
        }
    }

    void customZeroArgMethods(HttpServletResponse response, Note note) throws IOException {
        response.getWriter().println(note.size()); // FLAG
        response.getWriter().println("<p>" + note.length()); // FLAG
    }

    void noteItems(HttpServletResponse response, Note items) throws IOException {
        response.getWriter().println(items.size()); // FLAG
    }

    void listItems(HttpServletResponse response, List<String> items) throws IOException {
        response.getWriter().println(items.size()); // FLAG
    }

    void jsp(JspWriter out, String x) throws IOException {
        out.print(x); // FLAG
    }
}

import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.FileWriter;
import java.io.PrintWriter;
import org.apache.commons.text.StringEscapeUtils;
import org.owasp.encoder.Encode;
import org.springframework.web.util.HtmlUtils;

class XssSafe {
    void owaspEncoder(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().println("<h1>" + Encode.forHtml(request.getParameter("name")) + "</h1>");
        response.getWriter().println("<p title=\"" + Encode.forHtmlAttribute(request.getParameter("t")) + "\">");
    }

    void commonsText(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = StringEscapeUtils.escapeHtml4(request.getParameter("name"));
        response.getWriter().print(name);
    }

    void springHtmlUtils(HttpServletRequest request, HttpServletResponse response) throws Exception {
        PrintWriter out = response.getWriter();
        out.println(HtmlUtils.htmlEscape(request.getParameter("name")));
    }

    void esapi(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().println(ESAPI.encoder().encodeForHTML(request.getParameter("name")));
    }

    void constants(HttpServletResponse response) throws Exception {
        response.getWriter().println("<h1>Hello</h1>");
    }

    void replacedBeforeWrite(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = request.getParameter("name");
        name = "anonymous";
        response.getWriter().println(name);
    }

    // A PrintWriter over a file is not a response.
    void fileWriter(HttpServletRequest request) throws Exception {
        PrintWriter log = new PrintWriter(new FileWriter("audit.log"));
        log.println(request.getParameter("name"));
    }

    // Written to the response, but nothing from the request.
    void serverSide(HttpServletResponse response, String computed) throws Exception {
        response.getWriter().println(computed);
    }

    // An encoder applied inside a helper method (or an inner class) still dominates the write.
    void encodedInHelper(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String bar = new Encoder().encode(request.getParameter("name"));
        response.getWriter().write("Parameter value: " + bar);
    }

    void encodedInStaticHelper(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().println(encodeIt(request.getParameter("name")));
    }

    // A project-local encoder with an encoder name, whatever its receiver.
    void projectEncoder(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String bar = request.getParameter("name");
        response.getWriter().println("Item: '" + org.example.helpers.Utils.encodeForHTML(bar) + "'");
        response.getWriter().println(org.example.helpers.Utils.escapeHtml(bar));
    }

    // A helper that ignores its argument returns a constant.
    void constantFromHelper(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String bar = fixedGreeting(request.getParameter("name"));
        response.getWriter().println(bar);
    }

    // Numeric and boolean conversions cannot carry HTML markup.
    void numericAndBooleanWrites(HttpServletRequest request, HttpServletResponse response) throws Exception {
        int id = Integer.parseInt(request.getParameter("id"));
        double score = Double.parseDouble(request.getParameter("score"));
        boolean ok = request.getParameter("mode").equals("fast");
        float rand = new java.util.Random().nextFloat();
        response.getWriter().println(id);
        response.getWriter().println("Score: " + score + ", ok=" + ok + ", r=" + rand);
    }

    // Inline FileWriter PrintWriter is not a response writer.
    void inlineFileWriter(HttpServletRequest request) throws Exception {
        new PrintWriter(new FileWriter("audit.log")).println(request.getParameter("name"));
    }

    private static String encodeIt(String param) {
        return HtmlUtils.htmlEscape(param);
    }

    private static String fixedGreeting(String ignored) {
        return "hello";
    }

    private class Encoder {
        String encode(String param) {
            return ESAPI.encoder().encodeForHTML(param);
        }
    }
}

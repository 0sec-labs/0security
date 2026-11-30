import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.PrintWriter;
import org.apache.commons.text.StringEscapeUtils;
import org.owasp.encoder.Encode;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.util.HtmlUtils;

class XssVulnerable {
    void direct(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().println("<h1>Hello " + request.getParameter("name") + "</h1>");
    }

    void viaWriterVariable(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = request.getParameter("name");
        PrintWriter out = response.getWriter();
        out.print(name);
    }

    void viaOutputStream(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getOutputStream().print(request.getHeader("X-Name"));
    }

    void printfFormat(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().printf("<p>%s</p>", request.getParameter("q"));
    }

    void springParam(@RequestParam String q, HttpServletResponse response) throws Exception {
        response.getWriter().write("<b>" + q + "</b>");
    }

    // UNSAFE TWIN of the encoder fixtures: the encoder's result is thrown away.
    void encoderResultDiscarded(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = request.getParameter("name");
        Encode.forHtml(name);
        response.getWriter().println(name);
    }

    // UNSAFE TWIN: the encoded value is replaced by the raw one.
    void encodedThenReassigned(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String raw = request.getParameter("name");
        String name = Encode.forHtml(raw);
        name = raw;
        response.getWriter().println(name);
    }

    // UNSAFE TWIN: the encoded copy is written, but so is the raw value.
    void encodedAndRaw(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String raw = request.getParameter("name");
        response.getWriter().println(Encode.forHtml(raw) + raw);
    }

    // UNSAFE TWIN: encoders for another context do not make HTML safe.
    void wrongEncoders(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = request.getParameter("name");
        response.getWriter().println(Encode.forUriComponent(name));
        response.getWriter().println(StringEscapeUtils.escapeJava(name));
        response.getWriter().println(StringEscapeUtils.escapeCsv(name));
    }

    // UNSAFE TWIN: unescape reverses the encoding.
    void unescaped(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String name = request.getParameter("name");
        response.getWriter().println(HtmlUtils.htmlUnescape(name));
        response.getWriter().println(StringEscapeUtils.unescapeHtml4(name));
    }

    // UNSAFE TWIN of the file-writer exclusion: a writer of unknown origin (a
    // parameter) may be the response, so it is still a sink.
    void writerParameter(HttpServletRequest request, PrintWriter out) {
        out.println(request.getParameter("name"));
    }

    // UNSAFE TWIN of the helper rules: a helper that returns the value raw, or encodes it for
    // another context, is not a sanitiser.
    void rawHelper(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String bar = passThrough(request.getParameter("name"));
        response.getWriter().println(bar);
    }

    void wrongEncoderHelper(HttpServletRequest request, HttpServletResponse response) throws Exception {
        response.getWriter().println(uriEncoded(request.getParameter("name")));
    }

    private static String passThrough(String param) {
        return param.trim();
    }

    private static String uriEncoded(String param) {
        return Encode.forUriComponent(param);
    }
}

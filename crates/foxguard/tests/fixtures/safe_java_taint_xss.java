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
}

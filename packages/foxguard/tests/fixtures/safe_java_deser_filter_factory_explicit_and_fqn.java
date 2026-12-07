import java.io.ObjectInputFilter;
import java.io.InputStream;
import java.io.ObjectInputStream;

// The filter factory is the JDK's: no finding. (The fully qualified form is trusted only under a
// complete project index; see java_deser_filter_wildcard_index_safe.)
class Streams {
    Object viaExplicitImport(InputStream in) throws Exception {
        ObjectInputStream ois = new ObjectInputStream(in);
        ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.acme.*;!*"));
        return ois.readObject();
    }
}

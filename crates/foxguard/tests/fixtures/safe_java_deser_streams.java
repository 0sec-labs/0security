import java.io.InputStream;
import java.io.ObjectInputFilter;
import java.io.ObjectInputStream;
import java.io.ObjectStreamClass;
import org.apache.commons.io.serialization.ValidatingObjectInputStream;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

// Nothing in this file may be reported by java/no-unsafe-deserialization.
class SafeStreams {
    static class AllowlistStream extends ObjectInputStream {
        AllowlistStream(InputStream in) throws java.io.IOException {
            super(in);
        }

        @Override
        protected Class<?> resolveClass(ObjectStreamClass desc)
                throws java.io.IOException, ClassNotFoundException {
            if (!desc.getName().startsWith("com.example.model.")) {
                throw new java.io.InvalidClassException("Unauthorized class", desc.getName());
            }
            return super.resolveClass(desc);
        }
    }

    static class ReturnOrThrowStream extends ObjectInputStream {
        ReturnOrThrowStream(InputStream in) throws java.io.IOException {
            super(in);
        }

        @Override
        protected Class<?> resolveClass(ObjectStreamClass desc)
                throws java.io.IOException, ClassNotFoundException {
            if (desc.getName().startsWith("com.example.model.")) {
                return super.resolveClass(desc);
            }
            throw new java.io.InvalidClassException("Unauthorized class", desc.getName());
        }
    }

    Object returnOrThrow(InputStream in) throws Exception {
        return new ReturnOrThrowStream(in).readObject();
    }

    Object allowlistSubclass(InputStream in) throws Exception {
        return new AllowlistStream(in).readObject();
    }

    Object allowlistSubclassInLocal(InputStream in) throws Exception {
        ObjectInputStream ois = new AllowlistStream(in);
        return ois.readObject();
    }

    Object anonymousSubclass(InputStream in) throws Exception {
        ObjectInputStream ois = new ObjectInputStream(in) {
            @Override
            protected Class<?> resolveClass(ObjectStreamClass desc)
                    throws java.io.IOException, ClassNotFoundException {
                if (!desc.getName().equals("java.lang.String")) {
                    throw new java.io.InvalidClassException("Unauthorized class", desc.getName());
                }
                return super.resolveClass(desc);
            }
        };
        return ois.readObject();
    }

    Object filterSet(InputStream in) throws Exception {
        ObjectInputStream ois = new ObjectInputStream(in);
        ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.example.model.*;!*"));
        return ois.readObject();
    }

    Object filterWithLimitsAndRejects(InputStream in) throws Exception {
        ObjectInputStream ois = new ObjectInputStream(in);
        ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter(
                "maxdepth=5;com.example.model.*;!com.example.model.Internal;!*"));
        return ois.readObject();
    }

    Object filterOnParameter(ObjectInputStream ois) throws Exception {
        ois.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.example.model.*;!*"));
        return ois.readObject();
    }

    Object validating(InputStream in) throws Exception {
        ValidatingObjectInputStream ois = new ValidatingObjectInputStream(in);
        ois.accept(String.class);
        return ois.readObject();
    }

    Object validatingChained(InputStream in) throws Exception {
        return new ValidatingObjectInputStream(in).accept(String.class).readObject();
    }

    Object yamlSafe(String text) {
        Yaml yaml = new Yaml(new SafeConstructor());
        return yaml.load(text);
    }

    Object yamlSafeInline(String text) {
        return new Yaml(new SafeConstructor()).load(text);
    }

    // The name `feed` is a plain holder here; an ObjectInputStream of the same name in another
    // method must not make this read look like deserialization.
    Object holderBeforeAStreamOfTheSameName(Holder feed) {
        return feed.readObject();
    }

    Object streamWithTheSameName(InputStream in) throws Exception {
        ObjectInputStream feed = new ObjectInputStream(in);
        feed.setObjectInputFilter(ObjectInputFilter.Config.createFilter("com.example.model.*;!*"));
        return feed.readUnshared();
    }

    Object parserBeforeAYamlOfTheSameName(Holder parser, String text) {
        return parser.load(text);
    }

    Object yamlWithTheSameName(String text) {
        Yaml parser = new Yaml(new SafeConstructor());
        return parser.load(text);
    }

    static class Holder {
        Object readObject() {
            return null;
        }

        Object load(String text) {
            return null;
        }
    }
}

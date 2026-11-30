package sun.misc;

/** Stand-in for the JDK 8 class the OWASP Benchmark cases call; JDK 9+ removed it. Compile-time only. */
public class BASE64Encoder {
  public String encode(byte[] bytes) { return java.util.Base64.getEncoder().encodeToString(bytes); }
  public String encodeBuffer(byte[] bytes) { return encode(bytes); }
}

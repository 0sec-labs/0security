package sun.misc;

/** Stand-in for the JDK 8 class the OWASP Benchmark cases call; JDK 9+ removed it. Compile-time only. */
public class BASE64Decoder {
  public byte[] decodeBuffer(String text) throws java.io.IOException { return java.util.Base64.getMimeDecoder().decode(text); }
}

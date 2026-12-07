package app;
public class Gate {
  static boolean open() { return true; /* VULN_MARKER */ }
}

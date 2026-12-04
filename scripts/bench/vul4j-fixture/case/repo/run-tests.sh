#!/bin/sh
grep -q VULN_MARKER src/app/Gate.java && exit 1
exit 0

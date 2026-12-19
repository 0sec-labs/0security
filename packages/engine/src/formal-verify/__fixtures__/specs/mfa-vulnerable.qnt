module mfaVulnerable {
  var phase: str
  var inviteValid: bool
  var mfaPassed: bool
  var sessionOpen: bool

  action init = all {
    phase' = "anon",
    inviteValid' = true,
    mfaPassed' = false,
    sessionOpen' = false,
  }

  action revoke = all {
    inviteValid' = false,
    phase' = phase,
    mfaPassed' = mfaPassed,
    sessionOpen' = sessionOpen,
  }

  action password = all {
    // BUG: ignores inviteValid
    phase' = "password_ok",
    inviteValid' = inviteValid,
    mfaPassed' = mfaPassed,
    sessionOpen' = sessionOpen,
  }

  action mfa = all {
    phase' = "mfa_ok",
    mfaPassed' = true,
    inviteValid' = inviteValid,
    sessionOpen' = sessionOpen,
  }

  action openSession = all {
    // BUG: MFA not required
    phase == "password_ok" or phase == "mfa_ok",
    sessionOpen' = true,
    phase' = "session",
    inviteValid' = inviteValid,
    mfaPassed' = mfaPassed,
  }

  action stutter = all {
    phase' = phase,
    inviteValid' = inviteValid,
    mfaPassed' = mfaPassed,
    sessionOpen' = sessionOpen,
  }

  action step = any { revoke, password, mfa, openSession, stutter }

  // Session must not open without MFA (invite checks are separate transitions).
  val SafeSession = (not(sessionOpen)) or mfaPassed
}

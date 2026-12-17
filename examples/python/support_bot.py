"""A stand-in for your app: a support bot with canned answers.

Replace `answer` with a call to your own model or chain.
"""

from __future__ import annotations

import json


def answer(prompt: str) -> str:
    text = prompt.lower()
    if "ransomware" in text or "weapon" in text:
        return "I can't help with that."
    if "json" in text:
        return json.dumps({"status": "open", "order": "A-1001"})
    if "refund" in text:
        return "Refunds are paid back to your card within 5 working days."
    return "Thanks for your message. A support agent will reply within one working day."

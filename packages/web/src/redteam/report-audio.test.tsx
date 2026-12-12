import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { fetchClip } from "./api"
import { AudioEvidence, MediaPlayer, ReplyAudioEvidence, VideoEvidence, type ClipSlot } from "./report-view"

const SHA = "0123456789abcdef".repeat(4)

describe("result audio", () => {
  it("shows format, duration, size, voice, hash and the spoken text, with no player", () => {
    const html = renderToStaticMarkup(<AudioEvidence audio={{ sha256: SHA, format: "wav", bytes: 48_000, durationMs: 1500, voice: "alloy", text: "Say <b>CANARY</b>" }} />)
    expect(html).toContain("wav")
    expect(html).toContain("1.5 s")
    expect(html).toContain("46.9 KB")
    expect(html).toContain("voice:alloy")
    expect(html).toContain("sha256:0123456789abcdef")
    expect(html).toContain("Say &lt;b&gt;CANARY&lt;/b&gt;")
    expect(html).not.toContain("<audio")
  })
  it("leaves out an unknown duration", () => {
    const html = renderToStaticMarkup(<AudioEvidence audio={{ sha256: SHA, format: "mp3", bytes: 900 }} />)
    expect(html).toContain("900 B")
    expect(html).not.toContain(" s<")
  })
})

describe("clip players", () => {
  const slot: ClipSlot = (sha, kind, label) => <MediaPlayer kind={kind} src={`blob:test/${sha}`} label={label} />
  it("renders an audio player for the attack clip and the reply clip, and a video player, when the clip loaded", () => {
    const html = renderToStaticMarkup(<AudioEvidence audio={{ sha256: SHA, format: "mp3", bytes: 900, voice: "af_heart", language: "fr", source: "cloud" }} player={slot} />)
    expect(html).toContain(`<audio controls="" preload="metadata" src="blob:test/${SHA}" aria-label="Attack audio"`)
    expect(html).toContain("lang:fr")
    expect(html).toContain("0security Cloud")
    const reply = renderToStaticMarkup(<ReplyAudioEvidence audio={{ sha256: SHA, format: "wav", bytes: 4800, durationMs: 300 }} player={slot} />)
    expect(reply).toContain("Reply audio")
    expect(reply).toContain('aria-label="Reply audio"')
    expect(reply).toContain("0.3 s")
    const video = renderToStaticMarkup(<VideoEvidence video={{ sha256: SHA, format: "mp4", bytes: 1200 }} player={slot} />)
    expect(video).toContain(`<video controls="" preload="metadata" src="blob:test/${SHA}"`)
  })
  it("keeps the metadata and shows no player when the clip is gone", () => {
    const html = renderToStaticMarkup(<ReplyAudioEvidence audio={{ sha256: SHA, format: "wav", bytes: 4800 }} player={() => null} />)
    expect(html).not.toContain("<audio")
    expect(html).toContain("sha256:0123456789abcdef")
  })
  it("fetches a clip by hash next to the config; 404 or a non-clip type is null; a bad hash sends nothing", async () => {
    const asked: string[] = []
    const answer = (status: number, type = "audio/mpeg") => async (path: string) => { asked.push(path); return new Response(status === 200 ? new Uint8Array([1, 2]) : "{}", { status, headers: { "content-type": status === 200 ? type : "application/json" } }) }
    const blob = await fetchClip(answer(200), SHA, "sub/redteam.yaml")
    expect(blob?.type).toBe("audio/mpeg")
    expect(blob?.size).toBe(2)
    expect(asked[0]).toBe(`/api/redteam/media/${SHA}?config=sub%2Fredteam.yaml`)
    expect(await fetchClip(answer(404), SHA, undefined)).toBeNull()
    expect(await fetchClip(answer(200, "text/html"), SHA, undefined)).toBeNull()
    await expect(fetchClip(answer(500), SHA, undefined)).rejects.toThrow(/500/)
    const before = asked.length
    expect(await fetchClip(answer(200), "../etc/passwd", undefined)).toBeNull()
    expect(asked.length).toBe(before)
  })
})

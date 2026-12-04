Beta: attachment naming (off by default).

- Name pasted images, PDFs, Word/Excel/PowerPoint files and (Gemini only) audio/video by reading their content
- Unreadable files get a unique name from their type and creation time, e.g. 画像_2026-12-03_120233.png
- Only numbered / date-only names (Pasted image 2026…, IMG_1234, スクリーンショット 2026-…) are renamed; names with words are never touched
- Only files pasted or dropped into a note on this device (attached on mobile) are renamed automatically; synced files are ignored
- Images are sent only as a downscaled JPEG copy, never the original file
- Links in notes are repaired after renaming even if "Automatically update internal links" is off (code blocks are left alone)
- Account / billing / region errors stop processing instead of falling back to date names
- New command: batch-name attachments with meaningless names
- Settings: Settings → Japanese Auto Title → 添付ファイル（画像・PDFなど）

ベータ版：画像・PDF・Office文書などの中身をAIが読んで名前を付ける機能を追加しました（初期設定はオフ）。読めないときは「種類_日付_時刻」で重ならない名前にします。

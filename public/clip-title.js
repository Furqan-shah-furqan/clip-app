function getClipTitleFromText(text) {
  const clean = String(text || "")
    .replace(/<[^>]*>|https?:\/\/\S+|www\.\S+|@\w+|\[[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const lines = clean.match(/[^.!?]+[.!?]*/g)?.map((line) => line.trim()) || [];
  const meaningful = lines.filter((line) => line.split(/\s+/).length >= 3);
  const reaction = /\b(funny|hilarious|laugh(?:ed|ing)?|joke|ridiculous|shocked|shocking|surpris(?:e|ed|ing)|unbelievable|unexpected|can'?t believe|heartbreak(?:ing)?|heartbroken|cry(?:ing)?|cried|tears|scared|terrified|proud|miss you|love you)\b/i;
  const title = meaningful.find((line) => reaction.test(line)) || meaningful[0] || lines[0] || "";
  if (title.length <= 78) return title;
  const shortened = title.slice(0, 77).replace(/\s+\S*$/, "");
  return `${shortened}…`;
}

if (typeof module === "object") module.exports = getClipTitleFromText;

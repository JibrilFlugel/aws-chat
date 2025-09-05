const AWS = require("aws-sdk");
const pdf2pic = require("pdf2pic");
const { PDFDocument } = require("pdf-lib");
const pdfParse = require("pdf-parse");
const fs = require("fs");
const path = require("path");
const s3 = new AWS.S3();

// Vietnamese text normalization
function normalizeVietnameseText(text) {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u00a0/g, " ") // Non-breaking space
    .replace(/[\u2000-\u200B\u2028-\u2029\u202F\u205F\u3000]/g, " ") // Various spaces
    .replace(/\s+/g, " ")
    .trim();
}

exports.handler = async (event) => {
  console.log("Preprocessing started");

  for (const record of event.Records) {
    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));

    // Skip if it's already a metadata file
    if (key.includes(".metadata.json")) {
      continue;
    }

    // Only process PDF files
    if (!key.toLowerCase().endsWith(".pdf")) {
      console.log(`Skipping non-PDF file: ${key}`);
      continue;
    }

    try {
      console.log(`Processing ${key}`);

      // Get PDF from S3
      const pdfObject = await s3
        .getObject({
          Bucket: bucket,
          Key: key,
        })
        .promise();

      // Extract hyperlink annotations
      const hyperlinks = await extractEnhancedHyperlinks(pdfObject.Body, key);

      // Create metadata file
      const metadataKey = `${key}.metadata.json`;
      const metadata = {
        sourceFile: key,
        processedAt: new Date().toISOString(),
        hyperlinkCount: hyperlinks.length,
        hyperlinks: hyperlinks,
        extractionMethod: "pdf-lib-annotations",
      };

      // Store metadata in s3 bucket
      await s3
        .putObject({
          Bucket: bucket,
          Key: metadataKey,
          Body: JSON.stringify(metadata, null, 2),
          ContentType: "application/json",
        })
        .promise();

      console.log(
        `Metadata saved: ${metadataKey} (${hyperlinks.length} hyperlinks)`
      );
    } catch (error) {
      console.error(`Error processing ${key}:`, error.message);

      // Create error metadata file
      try {
        const errorMetadataKey = `${key}.metadata.json`;
        const errorMetadata = {
          sourceFile: key,
          processedAt: new Date().toISOString(),
          error: true,
          errorMessage: error.message,
          hyperlinkCount: 0,
          hyperlinks: [],
        };

        await s3
          .putObject({
            Bucket: bucket,
            Key: errorMetadataKey,
            Body: JSON.stringify(errorMetadata, null, 2),
            ContentType: "application/json",
          })
          .promise();

        console.log(`Error metadata saved: ${errorMetadataKey}`);
      } catch (metadataError) {
        console.error(`Failed to save error metadata:`, metadataError.message);
      }
    }
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ message: "Processing completed" }),
  };
};

// Chunking strategy for Vietnamese content
function createOptimizedChunks(text, metadata = {}) {
  const chunks = [];
  const maxChunkSize = 1000;
  const overlapSize = 100;

  // Detect document structure
  const sections = detectSections(text);

  for (const section of sections) {
    const sectionChunks = chunkSection(section, maxChunkSize, overlapSize);
    chunks.push(...sectionChunks);
  }

  return chunks.map((chunk, index) => ({
    id: `chunk_${index}`,
    content: chunk.content,
    metadata: {
      ...metadata,
      chunkIndex: index,
      sectionTitle: chunk.sectionTitle,
      contentType: chunk.contentType,
      language: detectLanguage(chunk.content),
      keyTerms: extractKeyTerms(chunk.content),
    },
  }));
}

function detectSections(text) {
  const sections = [];
  const lines = text.split("\n");
  let currentSection = { title: "", content: "", startIndex: 0 };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    // Vietnamese section patterns
    if (isHeading(line)) {
      // Save previous section
      if (currentSection.content.trim()) {
        sections.push({
          title: currentSection.title,
          content: currentSection.content.trim(),
          contentType: classifyContent(currentSection.content),
        });
      }

      // Start new section
      currentSection = {
        title: line,
        content: "",
        startIndex: i,
      };
    } else {
      currentSection.content += line + "\n";
    }
  }

  // Add final section
  if (currentSection.content.trim()) {
    sections.push({
      title: currentSection.title,
      content: currentSection.content.trim(),
      contentType: classifyContent(currentSection.content),
    });
  }

  return sections;
}

function isHeading(line) {
  if (!line || line.length === 0) return false;

  // Vietnamese heading patterns
  return (
    /^\d+\.\s/.test(line) || // 1. Numbered
    /^[IVX]+\./.test(line) || // Roman numerals
    (line.toUpperCase() === line && line.length < 100) || // All caps
    (/^[A-ZÀ-ỹ]/.test(line) && line.length < 80 && !line.includes(".")) // Title case
  );
}

function chunkSection(section, maxSize, overlap) {
  const chunks = [];
  const content = section.content;

  if (content.length <= maxSize) {
    return [
      {
        content: content,
        sectionTitle: section.title,
        contentType: section.contentType,
      },
    ];
  }

  // Split by sentences for Vietnamese
  const sentences = content.split(/[.!?:;]+|\n\s*\n/).filter((s) => s.trim());
  let currentChunk = "";

  for (const sentence of sentences) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence) continue;

    if ((currentChunk + trimmedSentence).length > maxSize && currentChunk) {
      chunks.push({
        content: currentChunk.trim(),
        sectionTitle: section.title,
        contentType: section.contentType,
      });

      // Add overlap
      const words = currentChunk.split(" ");
      const overlapWords = words.slice(-Math.floor(overlap / 6)); // Approx 6 chars per word
      currentChunk = overlapWords.join(" ") + " " + trimmedSentence;
    } else {
      currentChunk += (currentChunk ? " " : "") + trimmedSentence;
    }
  }

  if (currentChunk.trim()) {
    chunks.push({
      content: currentChunk.trim(),
      sectionTitle: section.title,
      contentType: section.contentType,
    });
  }

  return chunks;
}

function classifyContent(content) {
  const lowerContent = content.toLowerCase();

  if (lowerContent.includes("booking") || lowerContent.includes("đặt cọc"))
    return "booking-info";
  if (lowerContent.includes("thanh toán") || lowerContent.includes("payment"))
    return "payment-info";
  if (lowerContent.includes("ngân hàng") || lowerContent.includes("bank"))
    return "banking-info";
  if (lowerContent.includes("chính sách") || lowerContent.includes("policy"))
    return "policy-info";
  if (lowerContent.includes("liên hệ") || lowerContent.includes("contact"))
    return "contact-info";
  if (lowerContent.includes("giá") || lowerContent.includes("price"))
    return "pricing-info";
  if (lowerContent.includes("tham quan") || lowerContent.includes("visit"))
    return "visit-info";

  return "general-info";
}

function detectLanguage(text) {
  const vietnameseChars = /[À-ỹ]/;
  const vietnameseWords =
    /\b(và|của|có|là|được|trong|với|cho|từ|về|theo|như|để|khi|đã|sẽ|các|một|này|đó)\b/i;

  if (vietnameseChars.test(text) || vietnameseWords.test(text)) {
    return "vietnamese";
  }
  return "english";
}

function extractKeyTerms(text) {
  const terms = [];
  const lowerText = text.toLowerCase();

  // Real estate key terms
  const realEstateTerms = [
    "dự án",
    "booking",
    "đặt cọc",
    "thanh toán",
    "ngân hàng",
    "chính sách",
    "căn hộ",
    "cao tầng",
    "thấp tầng",
    "era",
  ];

  realEstateTerms.forEach((term) => {
    if (lowerText.includes(term)) {
      terms.push(term);
    }
  });

  return terms;
}

async function extractEnhancedHyperlinks(pdfBuffer, filename) {
  const hyperlinks = [];

  try {
    console.log(`Loading PDF document: ${filename}`);

    // Extract full text content for context analysis
    const pdfData = await pdfParse(pdfBuffer);
    const rawText = pdfData.text;
    const fullText = normalizeVietnameseText(rawText);
    const documentStructure = analyzeDocumentStructure(fullText);

    // Load PDF document using pdf-lib for annotations
    const pdfDoc = await PDFDocument.load(pdfBuffer);
    const pages = pdfDoc.getPages();

    console.log(`PDF has ${pages.length} pages`);

    // Process each page
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      const pageNumber = pageIndex + 1;

      console.log(`Processing page ${pageNumber}`);

      try {
        // Get page annotations
        const annotations = await getPageAnnotations(page, pageNumber);

        // Get page text for context
        const pageText = extractPageText(fullText, pageNumber, pages.length);

        // Process each annotation with enhanced context
        for (
          let annotIndex = 0;
          annotIndex < annotations.length;
          annotIndex++
        ) {
          const annotation = annotations[annotIndex];

          if (annotation.url) {
            const linkId = `${filename}-p${pageNumber}-${annotIndex}`;

            // Enhanced context analysis
            const context = extractLinkContext(annotation, pageText, fullText);
            const semantics = analyzeLinkSemantics(annotation.url, context);
            const relevanceScore = calculateRelevanceScore(
              annotation,
              context,
              semantics
            );

            hyperlinks.push({
              id: linkId,
              pageNumber: pageNumber,
              text: annotation.text || annotation.url,
              url: annotation.url,
              type: getUrlType(annotation.url),
              bounds: annotation.bounds,
              extractedFrom: "pdf-link-annotation",
              annotationType: annotation.annotationType || "Link",

              // Enhanced metadata
              context: {
                surrounding: context.surrounding,
                sentence: context.sentence,
                paragraph: context.paragraph,
                section: context.section,
                heading: context.nearestHeading,
              },
              semantics: {
                purpose: semantics.purpose,
                category: semantics.category,
                keywords: semantics.keywords,
                topics: semantics.topics,
              },
              relevanceScore: relevanceScore,
              documentStructure: {
                sectionTitle: documentStructure.getSectionForPage(pageNumber),
                documentType: documentStructure.type,
                position: {
                  pagePercent: (pageNumber / pages.length) * 100,
                  isInIntroduction: pageNumber <= Math.ceil(pages.length * 0.2),
                  isInConclusion: pageNumber >= Math.floor(pages.length * 0.8),
                },
              },
            });

            console.log(
              `Found hyperlink on page ${pageNumber}: ${annotation.url} (relevance: ${relevanceScore})`
            );
          }
        }
      } catch (pageError) {
        console.error(
          `Error processing page ${pageNumber}:`,
          pageError.message
        );
        continue;
      }
    }

    // Sort by relevance score (highest first)
    hyperlinks.sort((a, b) => b.relevanceScore - a.relevanceScore);

    console.log(
      `Extracted ${hyperlinks.length} enhanced hyperlinks from ${filename}`
    );
    return hyperlinks;
  } catch (error) {
    console.error("Error extracting enhanced hyperlinks:", error.message);

    // Try alternative extraction method
    console.log("Attempting alternative extraction method...");
    return await alternativeHyperlinkExtraction(pdfBuffer, filename);
  }
}

async function getPageAnnotations(page, pageNumber) {
  const annotations = [];

  try {
    // Get the page's annotation references
    const pageDict = page.node;
    const annotsRef = pageDict.get("Annots");

    if (!annotsRef) {
      console.log(`No annotations found on page ${pageNumber}`);
      return annotations;
    }

    // Resolve annotation references
    const annotObjs = annotsRef.asArray ? annotsRef.asArray() : [annotsRef];

    for (const annotRef of annotObjs) {
      try {
        const annotDict = annotRef.deref ? annotRef.deref() : annotRef;

        if (!annotDict) continue;

        // Check if this is a link annotation
        const subtype = annotDict.get("Subtype");
        if (subtype && subtype.toString() === "/Link") {
          // Get the action associated with the link
          const action = annotDict.get("A");
          if (action) {
            const actionType = action.get("S");

            // Handle URI actions (web links)
            if (actionType && actionType.toString() === "/URI") {
              const uri = action.get("URI");
              if (uri) {
                const url = uri
                  .toString()
                  .replace(/^\//, "")
                  .replace(/\0/g, "");

                // Get rectangle bounds
                const rect = annotDict.get("Rect");
                let bounds = null;
                if (rect && rect.asArray) {
                  const rectArray = rect.asArray();
                  bounds = {
                    x1: rectArray[0]?.asNumber() || 0,
                    y1: rectArray[1]?.asNumber() || 0,
                    x2: rectArray[2]?.asNumber() || 0,
                    y2: rectArray[3]?.asNumber() || 0,
                  };
                }

                // Try to get display text (contents)
                const contents = annotDict.get("Contents");
                const displayText = contents ? contents.toString() : null;

                annotations.push({
                  url: url,
                  text: displayText,
                  bounds: bounds,
                  annotationType: "URI Link",
                });
              }
            }

            // Handle GoToR actions (external file links)
            else if (actionType && actionType.toString() === "/GoToR") {
              const filespec = action.get("F");
              if (filespec) {
                const filename = filespec.toString();
                annotations.push({
                  url: `file://${filename}`,
                  text: filename,
                  bounds: null,
                  annotationType: "File Link",
                });
              }
            }
          }

          // Handle direct URI in annotation
          const directUri = annotDict.get("URI");
          if (directUri) {
            const url = directUri
              .toString()
              .replace(/^\//, "")
              .replace(/\0/g, "");
            annotations.push({
              url: url,
              text: null,
              bounds: null,
              annotationType: "Direct URI",
            });
          }
        }
      } catch (annotError) {
        console.error(
          `Error processing annotation on page ${pageNumber}:`,
          annotError.message
        );
        continue;
      }
    }

    console.log(
      `Found ${annotations.length} link annotations on page ${pageNumber}`
    );
    return annotations;
  } catch (error) {
    console.error(
      `Error getting annotations for page ${pageNumber}:`,
      error.message
    );
    return annotations;
  }
}

// Alternative extraction method using different approach
async function alternativeHyperlinkExtraction(pdfBuffer, filename) {
  const hyperlinks = [];

  try {
    console.log("Attempting raw PDF parsing for hyperlinks...");

    // Convert buffer to string for raw parsing
    const pdfContent = pdfBuffer.toString("binary");

    // Look for URI actions in PDF structure
    const uriPattern = /\/URI\s*\(\s*([^)]+)\s*\)/gi;
    const matches = [...pdfContent.matchAll(uriPattern)];

    matches.forEach((match, index) => {
      let url = match[1];

      // Clean up the URL
      url = url.replace(/\\([()])/g, "$1"); // Remove escape characters
      url = url.replace(/^\s*/, "").replace(/\s*$/, ""); // Trim whitespace

      // Skip if URL is too short or looks invalid
      if (url.length < 4) return;

      hyperlinks.push({
        id: `${filename}-raw-${index}`,
        pageNumber: null,
        text: url,
        url: url,
        type: getUrlType(url),
        bounds: null,
        extractedFrom: "raw-pdf-parsing",
        annotationType: "Raw URI",
      });
    });

    // Also look for direct URLs in the content
    const directUrlPattern = /https?:\/\/[^\s<>"{}|\\^`[\]()]+/gi;
    const urlMatches = [...pdfContent.matchAll(directUrlPattern)];

    urlMatches.forEach((match, index) => {
      const url = match[0];

      // Check if we already have this URL from URI extraction
      const exists = hyperlinks.some((link) => link.url === url);
      if (!exists) {
        hyperlinks.push({
          id: `${filename}-direct-${index}`,
          pageNumber: null,
          text: url,
          url: url,
          type: getUrlType(url),
          bounds: null,
          extractedFrom: "direct-url-parsing",
          annotationType: "Direct URL",
        });
      }
    });

    console.log(`Alternative extraction found ${hyperlinks.length} hyperlinks`);
    return hyperlinks;
  } catch (error) {
    console.error("Alternative extraction failed:", error.message);
    return [];
  }
}

// Enhanced context and semantic analysis functions
function analyzeDocumentStructure(fullText) {
  const headings = [];
  const lines = fullText.split("\n");

  // Detect headings (simple heuristic)
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length < 100) {
      // Check if line looks like a heading
      if (
        /^[A-Z][^.!?]*$/.test(trimmed) ||
        /^\d+\.\s/.test(trimmed) ||
        trimmed.toUpperCase() === trimmed
      ) {
        headings.push({ text: trimmed, lineIndex: index });
      }
    }
  });

  return {
    headings,
    type: detectDocumentType(fullText),
    getSectionForPage: (pageNumber) => {
      // Simple approximation - would need better page mapping
      const sectionIndex = Math.floor((pageNumber - 1) / 3);
      return headings[sectionIndex]?.text || "Unknown Section";
    },
  };
}

function detectDocumentType(text) {
  const lowerText = text.toLowerCase();

  // Real estate documents
  if (
    lowerText.includes("dự án") ||
    lowerText.includes("căn hộ") ||
    lowerText.includes("booking")
  )
    return "real-estate-project";
  if (lowerText.includes("chính sách") || lowerText.includes("tiến độ"))
    return "real-estate-policy";
  if (lowerText.includes("bảng giá") || lowerText.includes("phiếu tính giá"))
    return "real-estate-pricing";

  // General documents
  if (
    lowerText.includes("manual") ||
    lowerText.includes("guide") ||
    lowerText.includes("hướng dẫn")
  )
    return "manual";
  if (
    lowerText.includes("report") ||
    lowerText.includes("analysis") ||
    lowerText.includes("báo cáo")
  )
    return "report";
  if (
    lowerText.includes("policy") ||
    lowerText.includes("procedure") ||
    lowerText.includes("chính sách") ||
    lowerText.includes("quy trình")
  )
    return "policy";
  if (
    lowerText.includes("specification") ||
    lowerText.includes("requirements") ||
    lowerText.includes("yêu cầu") ||
    lowerText.includes("đặc tả")
  )
    return "specification";

  return "document";
}

function extractPageText(fullText, pageNumber, totalPages) {
  // Approximate page text extraction
  const lines = fullText.split("\n");
  const linesPerPage = Math.ceil(lines.length / totalPages);
  const startLine = (pageNumber - 1) * linesPerPage;
  const endLine = Math.min(startLine + linesPerPage, lines.length);

  return lines.slice(startLine, endLine).join("\n");
}

function extractLinkContext(annotation, pageText, fullText) {
  const url = annotation.url;
  const displayText = annotation.text || url;

  // Find surrounding context
  let surrounding = "";
  let sentence = "";
  let paragraph = "";
  let nearestHeading = "";

  const searchTerms = [
    displayText,
    "Click here",
    "click here",
    "Xem thêm",
    "Tải về",
    "Đăng ký",
  ];
  let foundIndex = -1;
  let foundTerm = "";

  for (const term of searchTerms) {
    const index = pageText.indexOf(term);
    if (index !== -1) {
      foundIndex = index;
      foundTerm = term;
      break;
    }
  }

  if (foundIndex !== -1) {
    // Extract surrounding text (100 chars)
    const start = Math.max(0, foundIndex - 100);
    const end = Math.min(pageText.length, foundIndex + foundTerm.length + 100);
    surrounding = pageText.substring(start, end).replace(/\s+/g, " ").trim();

    // Extract sentence
    const sentences = pageText.split(/[.!?:;]+|\n\s*\n/);
    sentence =
      sentences.find((s) => s.includes(foundTerm) || s.includes(displayText)) ||
      "";

    // Extract paragraph
    const paragraphs = pageText.split(/\n\s*\n/);
    paragraph =
      paragraphs.find(
        (p) => p.includes(foundTerm) || p.includes(displayText)
      ) || "";
  }

  // Heading detection for Vietnamese
  const lines = pageText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.includes(displayText) || line.includes(foundTerm)) {
      // Look backwards for a heading
      for (let j = i - 1; j >= 0; j--) {
        const prevLine = lines[j].trim();
        if (
          prevLine.length > 0 &&
          prevLine.length < 150 &&
          (/^[A-ZÀ-ỹ][^.!?]*$/.test(prevLine) || // Vietnamese uppercase
            /^\d+\.\s/.test(prevLine) || // Numbered headings
            prevLine.toUpperCase() === prevLine || // All caps
            /^[IVX]+\./.test(prevLine))
        ) {
          // Roman numerals
          nearestHeading = prevLine;
          break;
        }
      }
      break;
    }
  }

  return {
    surrounding,
    sentence: sentence.trim(),
    paragraph: paragraph.trim(),
    section: paragraph.substring(0, 300) + "...", // Longer for Vietnamese
    nearestHeading,
  };
}

function analyzeLinkSemantics(url, context) {
  const lowerUrl = url.toLowerCase();
  const contextText = (
    context.surrounding +
    " " +
    context.sentence
  ).toLowerCase();

  let purpose = "reference";
  if (
    contextText.includes("book") ||
    contextText.includes("reserve") ||
    contextText.includes("đặt") ||
    contextText.includes("booking")
  )
    purpose = "booking";
  if (
    contextText.includes("website") ||
    contextText.includes("more info") ||
    contextText.includes("thông tin")
  )
    purpose = "information";
  if (
    contextText.includes("contact") ||
    contextText.includes("phone") ||
    contextText.includes("liên hệ") ||
    contextText.includes("gọi")
  )
    purpose = "contact";
  if (
    contextText.includes("map") ||
    contextText.includes("location") ||
    contextText.includes("bản đồ") ||
    contextText.includes("địa chỉ")
  )
    purpose = "navigation";
  if (
    contextText.includes("review") ||
    contextText.includes("feedback") ||
    contextText.includes("đánh giá")
  )
    purpose = "reviews";
  if (
    contextText.includes("price") ||
    contextText.includes("cost") ||
    contextText.includes("giá") ||
    contextText.includes("bảng giá")
  )
    purpose = "pricing";
  if (contextText.includes("download") || contextText.includes("tải xuống"))
    purpose = "download";
  if (
    contextText.includes("example") ||
    contextText.includes("demo") ||
    contextText.includes("ví dụ")
  )
    purpose = "example";
  if (
    contextText.includes("form") ||
    contextText.includes("đăng ký") ||
    contextText.includes("hồ sơ")
  )
    purpose = "form";
  if (
    contextText.includes("payment") ||
    contextText.includes("thanh toán") ||
    contextText.includes("chuyển khoản")
  )
    purpose = "payment";

  let category = "external";
  if (
    lowerUrl.includes("era") ||
    contextText.includes("era") ||
    contextText.includes("đại lý")
  )
    category = "agency";
  if (
    contextText.includes("ngân hàng") ||
    contextText.includes("bank") ||
    lowerUrl.includes("ncb") ||
    lowerUrl.includes("vcb")
  )
    category = "banking";
  if (
    contextText.includes("form") ||
    contextText.includes("đăng ký") ||
    contextText.includes("booking")
  )
    category = "forms";
  if (
    contextText.includes("chính sách") ||
    contextText.includes("policy") ||
    contextText.includes("ưu đãi")
  )
    category = "policy";

  // Extract keywords
  const keywords = extractKeywords(contextText + " " + url);

  // Identify topics
  const topics = identifyTopics(contextText, url);

  return {
    purpose,
    category,
    keywords,
    topics,
  };
}

function extractKeywords(text) {
  const stopWords = new Set([
    // English
    "the",
    "a",
    "an",
    "and",
    "or",
    "but",
    "in",
    "on",
    "at",
    "to",
    "for",
    "of",
    "with",
    "by",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "have",
    "has",
    "had",
    "do",
    "does",
    "did",
    "will",
    "would",
    "could",
    "should",
    "may",
    "might",
    "can",
    "this",
    "that",
    "these",
    "those",
    // Vietnamese
    "và",
    "của",
    "có",
    "là",
    "được",
    "trong",
    "với",
    "cho",
    "từ",
    "về",
    "theo",
    "như",
    "để",
    "khi",
    "đã",
    "sẽ",
    "các",
    "một",
    "này",
    "đó",
    "những",
    "tại",
    "trên",
    "dưới",
    "sau",
    "trước",
    "giữa",
    "ngoài",
    "bên",
    "cùng",
    "nhưng",
    "mà",
    "nếu",
    "thì",
    "hay",
    "hoặc",
    "vì",
    "do",
    "bởi",
    "qua",
    "đến",
    "ra",
    "vào",
    "lên",
    "xuống",
  ]);

  const words = text
    .toLowerCase()
    .replace(/[^a-zA-ZÀ-ỹ0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !stopWords.has(word)); // Remove stopwords

  // Count frequency and return top keywords
  const frequency = {};
  words.forEach((word) => {
    frequency[word] = (frequency[word] || 0) + 1;
  });

  return Object.entries(frequency)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([word]) => word);
}

function identifyTopics(contextText, url) {
  const topics = [];
  const text = (contextText + " " + url).toLowerCase();

  // Real estate topics
  if (
    text.includes("dự án") ||
    text.includes("project") ||
    text.includes("căn hộ") ||
    text.includes("apartment")
  )
    topics.push("real-estate");
  if (
    text.includes("booking") ||
    text.includes("đặt cọc") ||
    text.includes("reservation") ||
    text.includes("đăng ký")
  )
    topics.push("booking");
  if (
    text.includes("thanh toán") ||
    text.includes("payment") ||
    text.includes("tiền") ||
    text.includes("price") ||
    text.includes("giá")
  )
    topics.push("payment");
  if (
    text.includes("ngân hàng") ||
    text.includes("bank") ||
    text.includes("vay") ||
    text.includes("loan")
  )
    topics.push("banking");
  if (
    text.includes("chính sách") ||
    text.includes("policy") ||
    text.includes("ưu đãi") ||
    text.includes("incentive")
  )
    topics.push("policy");
  if (
    text.includes("liên hệ") ||
    text.includes("contact") ||
    text.includes("phone") ||
    text.includes("email")
  )
    topics.push("contact");
  if (
    text.includes("tham quan") ||
    text.includes("visit") ||
    text.includes("showroom") ||
    text.includes("tour")
  )
    topics.push("visit");
  if (
    text.includes("hồ sơ") ||
    text.includes("document") ||
    text.includes("giấy tờ") ||
    text.includes("form")
  )
    topics.push("documentation");
  // General topics
  if (
    text.includes("doc") ||
    text.includes("guide") ||
    text.includes("manual") ||
    text.includes("hướng dẫn")
  )
    topics.push("documentation");
  if (
    text.includes("support") ||
    text.includes("help") ||
    text.includes("faq") ||
    text.includes("hỗ trợ")
  )
    topics.push("support");
  if (
    text.includes("download") ||
    text.includes("install") ||
    text.includes("setup") ||
    text.includes("tải về")
  )
    topics.push("installation");
  if (
    text.includes("example") ||
    text.includes("demo") ||
    text.includes("tutorial") ||
    text.includes("ví dụ")
  )
    topics.push("examples");
  if (
    text.includes("security") ||
    text.includes("auth") ||
    text.includes("login") ||
    text.includes("bảo mật")
  )
    topics.push("security");

  return topics.length > 0 ? topics : ["general"];
}

function calculateRelevanceScore(annotation, context, semantics) {
  let score = 0;

  // Base score
  score += 10;

  // Context quality bonus
  if (context.surrounding.length > 20) score += 15;
  if (context.sentence.length > 10) score += 10;
  if (context.nearestHeading) score += 20;

  // Semantic relevance bonus
  if (semantics.purpose !== "reference") score += 15;
  if (semantics.category !== "external") score += 10;
  if (semantics.keywords.length > 2) score += 10;
  if (semantics.topics.length > 1) score += 5;

  // URL quality bonus
  const url = annotation.url.toLowerCase();
  if (url.includes("docs") || url.includes("api") || url.includes("guide"))
    score += 20;
  if (url.startsWith("https://")) score += 5;

  // Display text quality
  if (annotation.text && annotation.text !== annotation.url) score += 15;

  return Math.min(100, score); // Max at 100
}

function getUrlType(url) {
  if (!url) return "unknown";

  const lowerUrl = url.toLowerCase();

  if (lowerUrl.includes("@") && lowerUrl.includes(".")) {
    return "email";
  } else if (lowerUrl.startsWith("mailto:")) {
    return "email";
  } else if (lowerUrl.startsWith("tel:")) {
    return "telephone";
  } else if (lowerUrl.startsWith("ftp://")) {
    return "ftp";
  } else if (lowerUrl.startsWith("file://")) {
    return "file";
  } else if (
    lowerUrl.startsWith("http://") ||
    lowerUrl.startsWith("https://") ||
    lowerUrl.startsWith("www.")
  ) {
    return "web";
  } else {
    return "other";
  }
}

module.exports = {
  handler: exports.handler,
  createOptimizedChunks,
  detectSections,
  classifyContent,
  detectLanguage,
  extractKeyTerms,
};

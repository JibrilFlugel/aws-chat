function createOptimizedChunks(text, metadata = {}) {
  const chunks = [];
  const maxChunkSize = 1000;
  const overlapSize = 100;
  
  // Normalize Vietnamese text
  const normalizedText = normalizeVietnameseText(text);
  
  // Detect document structure
  const sections = detectSections(normalizedText);
  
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
      wordCount: chunk.content.split(/\s+/).length,
      charCount: chunk.content.length
    }
  }));
}

function normalizeVietnameseText(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ') // Non-breaking space
    .replace(/[\u2000-\u200B\u2028-\u2029\u202F\u205F\u3000]/g, ' ') // Various spaces
    .replace(/\s+/g, ' ')
    .trim();
}

function detectSections(text) {
  const sections = [];
  const lines = text.split('\n');
  let currentSection = { title: 'Introduction', content: '', startIndex: 0 };
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    
    if (isHeading(line)) {
      // Save previous section
      if (currentSection.content.trim()) {
        sections.push({
          title: currentSection.title,
          content: currentSection.content.trim(),
          contentType: classifyContent(currentSection.content)
        });
      }
      
      // Start new section
      currentSection = {
        title: line,
        content: '',
        startIndex: i
      };
    } else if (line) {
      currentSection.content += line + '\n';
    }
  }
  
  // Add final section
  if (currentSection.content.trim()) {
    sections.push({
      title: currentSection.title,
      content: currentSection.content.trim(),
      contentType: classifyContent(currentSection.content)
    });
  }
  
  return sections.length > 0 ? sections : [{
    title: 'Document Content',
    content: text,
    contentType: 'general-info'
  }];
}

function isHeading(line) {
  if (!line || line.length === 0) return false;
  
  // Vietnamese heading patterns
  return (
    /^\d+\.\s/.test(line) || // 1. Numbered
    /^[IVX]+\./.test(line) || // Roman numerals
    (line.toUpperCase() === line && line.length < 100 && line.length > 3) || // All caps
    /^[A-ZÀ-Ỹ]/.test(line) && line.length < 80 && !line.includes('.') && !line.includes(',') // Title case
  );
}

function chunkSection(section, maxSize, overlap) {
  const chunks = [];
  const content = section.content;
  
  if (content.length <= maxSize) {
    return [{
      content: content,
      sectionTitle: section.title,
      contentType: section.contentType
    }];
  }
  
  // Split by sentences for Vietnamese 
  const sentences = content.split(/[.!?:;]+|\n\s*\n/).filter(s => s.trim());
  let currentChunk = '';
  
  for (const sentence of sentences) {
    const trimmedSentence = sentence.trim();
    if (!trimmedSentence) continue;
    
    const potentialChunk = currentChunk + (currentChunk ? ' ' : '') + trimmedSentence;
    
    if (potentialChunk.length > maxSize && currentChunk) {
      chunks.push({
        content: currentChunk.trim(),
        sectionTitle: section.title,
        contentType: section.contentType
      });
      
      // Overlap 
      const words = currentChunk.split(' ');
      const overlapWords = words.slice(-Math.floor(overlap / 6)); // Approx 6-7 chars per word
      currentChunk = overlapWords.join(' ') + ' ' + trimmedSentence;
    } else {
      currentChunk = potentialChunk;
    }
  }
  
  if (currentChunk.trim()) {
    chunks.push({
      content: currentChunk.trim(),
      sectionTitle: section.title,
      contentType: section.contentType
    });
  }
  
  return chunks;
}

function classifyContent(content) {
  const lowerContent = content.toLowerCase();
  
  // Real estate specific classifications
  if (lowerContent.includes('booking') || lowerContent.includes('đặt cọc') || lowerContent.includes('đăng ký')) return 'booking-info';
  if (lowerContent.includes('thanh toán') || lowerContent.includes('payment') || lowerContent.includes('tiến độ')) return 'payment-info';
  if (lowerContent.includes('ngân hàng') || lowerContent.includes('bank') || lowerContent.includes('vay') || lowerContent.includes('ncb') || lowerContent.includes('vcb')) return 'banking-info';
  if (lowerContent.includes('chính sách') || lowerContent.includes('policy') || lowerContent.includes('ưu đãi') || lowerContent.includes('chiết khấu')) return 'policy-info';
  if (lowerContent.includes('liên hệ') || lowerContent.includes('contact') || lowerContent.includes('admin') || lowerContent.includes('email')) return 'contact-info';
  if (lowerContent.includes('giá') || lowerContent.includes('price') || lowerContent.includes('bảng giá') || lowerContent.includes('phiếu tính')) return 'pricing-info';
  if (lowerContent.includes('tham quan') || lowerContent.includes('visit') || lowerContent.includes('đăng ký tham quan')) return 'visit-info';
  if (lowerContent.includes('hồ sơ') || lowerContent.includes('document') || lowerContent.includes('giấy tờ') || lowerContent.includes('cccd')) return 'document-info';
  if (lowerContent.includes('lộ trình') || lowerContent.includes('timeline') || lowerContent.includes('triển khai')) return 'timeline-info';
  if (lowerContent.includes('thưởng') || lowerContent.includes('bonus') || lowerContent.includes('khuyến mãi')) return 'incentive-info';
  
  return 'general-info';
}

function detectLanguage(text) {
  const vietnameseChars = /[À-Ỹà-ỹ]/;
  const vietnameseWords = /\b(và|của|có|là|được|trong|với|cho|từ|về|theo|như|để|khi|đã|sẽ|các|một|này|đó|dự án|căn hộ|booking|thanh toán)\b/i;
  
  const vietnameseCharCount = (text.match(vietnameseChars) || []).length;
  const totalChars = text.length;
  const vietnameseRatio = vietnameseCharCount / totalChars;
  
  if (vietnameseRatio > 0.05 || vietnameseWords.test(text)) {
    return 'vietnamese';
  }
  return 'english';
}

function extractKeyTerms(text) {
  const terms = [];
  const lowerText = text.toLowerCase();
  
  // Real estate key terms
  const realEstateTerms = [
    'dự án', 'booking', 'đặt cọc', 'thanh toán', 'ngân hàng',
    'chính sách', 'căn hộ', 'cao tầng', 'thấp tầng', 'era',
    'studio', '1pn', '2pn', 'casa', 'townhouse', 'villa',
    'ưu đãi', 'chiết khấu', 'vay vốn', 'lãi suất', 'bàn giao', 'tham quan',
    'admin', 'hồ sơ', 'cccd', 'chuyển khoản', 'thưởng nóng', 'agent'
  ];
  
  realEstateTerms.forEach(term => {
    if (lowerText.includes(term)) {
      terms.push(term);
    }
  });
  
  return [...new Set(terms)]; // Remove duplicates
}

// Semantic chunking 
function createSemanticChunks(text, metadata = {}) {
  const normalizedText = normalizeVietnameseText(text);
  const sections = detectSections(normalizedText);
  const chunks = [];
  
  for (const section of sections) {
    // Smaller chunks for important sections
    const isImportantSection = ["booking", "payment", "policy", "contact"].some(
      (keyword) => section.contentType.includes(keyword)
    );

    const maxSize = isImportantSection ? 600 : 1000;
    const overlap = isImportantSection ? 150 : 100;

    const sectionChunks = chunkSection(section, maxSize, overlap);
    chunks.push(...sectionChunks);
  }
  
  return chunks.map((chunk, index) => ({
    id: `semantic_chunk_${index}`,
    content: chunk.content,
    metadata: {
      ...metadata,
      chunkIndex: index,
      sectionTitle: chunk.sectionTitle,
      contentType: chunk.contentType,
      language: detectLanguage(chunk.content),
      keyTerms: extractKeyTerms(chunk.content),
      importance: getContentImportance(chunk.contentType),
      wordCount: chunk.content.split(/\s+/).length
    }
  }));
}

function getContentImportance(contentType) {
  const importanceMap = {
    'booking-info': 'high',
    'payment-info': 'high',
    'contact-info': 'high',
    'pricing-info': 'high',
    'policy-info': 'medium',
    'banking-info': 'medium',
    'visit-info': 'medium',
    'document-info': 'medium',
    'timeline-info': 'low',
    'incentive-info': 'low',
    'general-info': 'low'
  };
  
  return importanceMap[contentType] || 'low';
}

module.exports = {
  createOptimizedChunks,
  createSemanticChunks,
  normalizeVietnameseText,
  detectSections,
  classifyContent,
  detectLanguage,
  extractKeyTerms,
  getContentImportance
};
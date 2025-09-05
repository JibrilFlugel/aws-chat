const {
  BedrockAgentRuntimeClient,
  RetrieveAndGenerateCommand,
} = require("@aws-sdk/client-bedrock-agent-runtime");
const AWS = require("aws-sdk");

const client = new BedrockAgentRuntimeClient({
  region: process.env.AWS_REGION,
});
const s3 = new AWS.S3();

exports.handler = async (event, context) => {
  let body;
  try {
    body = typeof event.body === "string" ? JSON.parse(event.body) : event.body;
  } catch (e) {
    return makeResults(400, "Invalid JSON in request body", null, null);
  }

  const { question, requestSessionId } = body;

  try {
    const input = {
      sessionId: requestSessionId,
      input: {
        text: question,
      },
      retrieveAndGenerateConfiguration: {
        type: "KNOWLEDGE_BASE",
        knowledgeBaseConfiguration: {
          knowledgeBaseId: process.env.KNOWLEDGE_BASE_ID,
          modelArn: `arn:aws:bedrock:${process.env.AWS_REGION}::foundation-model/${process.env.MODEL_ID}`,
        },
      },
    };

    const command = new RetrieveAndGenerateCommand(input);
    const response = await client.send(command);
    const location = response.citations[0]?.retrievedReferences[0]?.location;
    const sourceType = location?.type;

    // Enhanced citation with hyperlinks
    let enhancedCitation = null;
    if (location?.s3Location?.uri) {
      enhancedCitation = await getEnhancedCitation(location.s3Location.uri);
    }

    switch (sourceType) {
      case "S3":
        return makeResults(
          200,
          response.output.text,
          enhancedCitation || location?.s3Location.uri,
          response.sessionId
        );
      default:
        return makeResults(200, response.output.text, null, response.sessionId);
    }
  } catch (err) {
    console.error("Query failed:", err.message);
    return makeResults(
      500,
      "Server side error: please check function logs",
      null,
      null
    );
  }
};

async function getEnhancedCitation(s3Uri) {
  try {
    // Extract bucket and key from S3 URI
    const match = s3Uri.match(/s3:\/\/([^\/]+)\/(.+)/);
    if (!match) return s3Uri;

    const [, bucket, key] = match;
    const metadataKey = `${key}.metadata.json`;

    // Get metadata file
    const metadata = await s3
      .getObject({
        Bucket: bucket,
        Key: metadataKey,
      })
      .promise();

    const metadataContent = JSON.parse(metadata.Body.toString());

    // Filter and enhance hyperlinks
    const relevantLinks = filterRelevantLinks(metadataContent.hyperlinks || []);
    const categorizedLinks = categorizeLinks(relevantLinks);

    return {
      document: s3Uri,
      sourceFile: metadataContent.sourceFile,
      processedAt: metadataContent.processedAt,
      extractionMethod: metadataContent.extractionMethod,
      totalLinks: metadataContent.hyperlinkCount || 0,
      relevantLinks: relevantLinks.length,

      // Categorized links for better presentation
      linksByCategory: categorizedLinks,

      // Top relevant links (for quick access)
      topLinks: relevantLinks.slice(0, 5),

      // Link summary
      linkSummary: generateLinkSummary(relevantLinks),
    };
  } catch (error) {
    console.log("No metadata found, using basic citation:", error.message);
    return s3Uri;
  }
}

function filterRelevantLinks(hyperlinks) {
  return hyperlinks
    .filter((link) => {
      // Filter by relevance score (keep links with score >= 40)
      if (link.relevanceScore && link.relevanceScore < 40) return false;

      // Filter out low-quality links
      if (!link.url || link.url.length < 10) return false;

      // Keep links with good context
      if (
        link.context &&
        link.context.surrounding &&
        link.context.surrounding.length > 10
      )
        return true;

      // Keep links with semantic information
      if (link.semantics && link.semantics.purpose !== "reference") return true;

      return false;
    })
    .sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0)); // Sort by relevance
}

function categorizeLinks(hyperlinks) {
  const categories = {
    documentation: [],
    api: [],
    support: [],
    examples: [],
    external: [],
    other: [],
  };

  hyperlinks.forEach((link) => {
    const category = link.semantics?.category || "other";
    if (categories[category]) {
      categories[category].push({
        url: link.url,
        text: link.text,
        purpose: link.semantics?.purpose,
        relevanceScore: link.relevanceScore,
        context: link.context?.surrounding?.substring(0, 100) + "...",
        section:
          link.context?.nearestHeading || link.documentStructure?.sectionTitle,
        pageNumber: link.pageNumber,
        topics: link.semantics?.topics || [],
      });
    } else {
      categories.other.push({
        url: link.url,
        text: link.text,
        relevanceScore: link.relevanceScore,
        context: link.context?.surrounding?.substring(0, 100) + "...",
        pageNumber: link.pageNumber,
      });
    }
  });

  // Remove empty categories
  Object.keys(categories).forEach((key) => {
    if (categories[key].length === 0) {
      delete categories[key];
    }
  });

  return categories;
}

function generateLinkSummary(hyperlinks) {
  const summary = {
    totalRelevant: hyperlinks.length,
    averageRelevance: 0,
    topTopics: [],
    linkTypes: {},
  };

  if (hyperlinks.length === 0) return summary;

  // Calculate average relevance
  const totalScore = hyperlinks.reduce(
    (sum, link) => sum + (link.relevanceScore || 0),
    0
  );
  summary.averageRelevance = Math.round(totalScore / hyperlinks.length);

  // Count link types
  hyperlinks.forEach((link) => {
    const type = link.type || "unknown";
    summary.linkTypes[type] = (summary.linkTypes[type] || 0) + 1;
  });

  // Extract top topics
  const topicCount = {};
  hyperlinks.forEach((link) => {
    if (link.semantics?.topics) {
      link.semantics.topics.forEach((topic) => {
        topicCount[topic] = (topicCount[topic] || 0) + 1;
      });
    }
  });

  summary.topTopics = Object.entries(topicCount)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([topic]) => topic);

  return summary;
}

function makeResults(
  statusCode,
  responseText,
  citationText,
  responseSessionId
) {
  return {
    statusCode: statusCode,
    body: JSON.stringify({
      response: responseText,
      citation: citationText,
      sessionId: responseSessionId,
    }),
    headers: {
      "Access-Control-Allow-Origin": "*",
    },
  };
}

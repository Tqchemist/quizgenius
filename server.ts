import express from 'express';
import multer from 'multer';
import { GoogleGenAI } from '@google/genai';
import path from 'path';
import { createServer as createViteServer } from 'vite';

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // Configure Multer for memory storage
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB limit
  });

  app.post('/api/generate', upload.single('document'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const { difficulty = 'medium', count = 10, type = 'mixed' } = req.body;
      const apiKey = process.env.GEMINI_API_KEY;

      if (!apiKey) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
      }

      const ai = new GoogleGenAI({ apiKey });

      let typeInstruction = 'Multiple Choice Questions (with 4 options each) and True/False questions';
      if (type === 'mcq') {
        typeInstruction = 'Multiple Choice Questions (with 4 options each)';
      } else if (type === 'tf') {
        typeInstruction = 'True/False questions';
      }

      let documentText = '';
      if (req.file.mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        const mammoth = await import('mammoth');
        const result = await mammoth.extractRawText({ buffer: req.file.buffer });
        documentText = result.value;
      } else if (req.file.mimetype === 'application/pdf') {
        // @ts-ignore
        const pdfParse = (await import('pdf-parse')).default || (await import('pdf-parse'));
        const result = await pdfParse(req.file.buffer);
        documentText = result.text;
      } else {
        documentText = req.file.buffer.toString('utf-8');
      }

      // Truncate document if it's exceptionally large to avoid Gemini Free Tier quota issues.
      // 700,000 chars is roughly 150,000-200,000 tokens which should fit comfortably.
      const MAX_CHARS = 700000;
      if (documentText.length > MAX_CHARS) {
        documentText = documentText.substring(0, MAX_CHARS) + "\n\n...[DOCUMENT HAS BEEN TRUNCATED DUE TO FILE SIZE/TOKEN LIMITS]...";
      }

      const prompt = `You are an expert educational assessment creator. Based ONLY on the content of the attached document, generate exactly ${count} ${typeInstruction} at a "${difficulty}" difficulty level.

Document Content:
${documentText}

      You MUST respond with ONLY a valid, raw JSON array of objects representing the questions. DO NOT output code blocks, markdown wrappers (\`\`\`json), or any other text.
      
      Schema for each object in the array:
      {
        "question": "The question text",
        "type": "mcq" or "tf",
        "options": ["Option A", "Option B", "Option C", "Option D"] (for tf, just ["True", "False"]),
        "answer": "The EXACT string from options that is correct",
        "explanation": "A brief explanation of why this answer is correct based on the text"
      }`;

      // Call Gemini 2.5 Flash
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            parts: [
              { text: prompt },
            ],
          },
        ],
        config: {
            temperature: 0.2, // Low temp for factual accuracy
        }
      });

      const rawText = response.text || '';
      
      // Clean up markdown markers if Gemini ignores instructions
      const cleanedText = rawText.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();

      let questions = [];
      try {
        questions = JSON.parse(cleanedText);
      } catch (parseErr: any) {
        try {
          const lastBrace = cleanedText.lastIndexOf('}');
          if (lastBrace !== -1) {
             const truncated = cleanedText.substring(0, lastBrace + 1);
             const firstBracket = truncated.indexOf('[');
             if (firstBracket !== -1) {
                 questions = JSON.parse(truncated.substring(firstBracket) + ']');
             } else {
                 throw parseErr;
             }
          } else {
             throw parseErr;
          }
        } catch (recoverErr) {
          console.error("Failed to parse JSON target:", cleanedText.substring(0, 500));
          return res.status(500).json({ error: 'Failed to parse AI response into valid JSON.', details: parseErr.message });
        }
      }

      if (!Array.isArray(questions)) {
          return res.status(500).json({ error: 'AI returned malformed data (not an array).' });
      }

      res.json({ questions });
    } catch (error: any) {
      console.error("API Error:", error);
      
      let statusCode = 500;
      let errorMessage = error.message || 'An unexpected error occurred during generation.';
      
      const errorString = JSON.stringify(error) + " " + errorMessage;
      if (error?.status === 429 || error?.code === 429 || errorString.includes('429') || errorString.toLowerCase().includes('quota') || errorString.includes('RESOURCE_EXHAUSTED')) {
        statusCode = 429;
        errorMessage = 'Rate limit exceeded or document too large for the current Free Tier AI quota. Please try a smaller document or wait a moment and try again.';
      }

      res.status(statusCode).json({ error: errorMessage });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

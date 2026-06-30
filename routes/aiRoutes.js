const { Router } = require('express');
const { generateText, generateJson, chat, chatInventario, analyzeImage } = require('../controllers/aiController');
const authMiddleware = require('../middleware/authMiddleware');
const router = Router();

router.post('/text', generateText);
router.post('/json', generateJson);
router.post('/chat', chat);
router.post('/chat-inventario', chatInventario);
router.post('/analyze-image', authMiddleware, analyzeImage);

module.exports = router;
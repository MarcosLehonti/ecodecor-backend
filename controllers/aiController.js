const { GoogleGenerativeAI } = require('@google/generative-ai');
const { 
  Quotation, Product, ProductStock, 
  InventoryMovement, User, QuotationItem 
} = require('../models');
const { fn, col, Op, literal } = require('sequelize');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: 'gemini-3.1-flash-lite' });

const jsonModel = genAI.getGenerativeModel({
  model: 'gemini-3.1-flash-lite',
  generationConfig: { responseMimeType: 'application/json' },
});

// Función interna que obtiene los KPIs sin HTTP
const fetchKpis = async () => {
  const totalProducts   = await Product.count();
  const totalQuotations = await Quotation.count();
  const totalMovements  = await InventoryMovement.count();
  const totalBilled     = await Quotation.sum('total', { where: { status: 'aprobada' } });

  const quotationsByStatus = await Quotation.findAll({
    attributes: ['status', [fn('COUNT', col('id')), 'total']],
    group: ['status'],
    raw: true,
  });

  const lowStockProducts = await ProductStock.findAll({
    where: { quantity: { [Op.lt]: 10 } },
    include: [{ model: Product, attributes: ['id', 'code', 'name', 'unit', 'category'] }],
    order: [['quantity', 'ASC']],
  });

  const topProducts = await QuotationItem.findAll({
    attributes: [
      'productId',
      [fn('SUM', col('QuotationItem.quantity')), 'totalQuantity'],
      [fn('SUM', col('QuotationItem.subtotal')), 'totalRevenue'],
    ],
    include: [
      { model: Product, as: 'product', attributes: ['id', 'code', 'name', 'unit', 'category'] },
      { model: Quotation, attributes: [], where: { status: 'aprobada' } },
    ],
    group: ['productId', 'product.id'],
    order: [[literal('"totalRevenue"'), 'DESC']],
    limit: 5,
    raw: false,
  });

  return {
    summary: {
      totalProducts,
      totalQuotations,
      totalMovements,
      totalBilled: parseFloat(totalBilled || 0),
    },
    quotations: { byStatus: quotationsByStatus },
    lowStockProducts: lowStockProducts.map((s) => ({
      product: s.Product,
      quantity: parseFloat(s.quantity),
      reserved: parseFloat(s.reservedQuantity),
      available: parseFloat(s.quantity) - parseFloat(s.reservedQuantity),
    })),
    topProducts: topProducts.map((p) => ({
      product: p.product,
      totalQuantity: parseFloat(p.dataValues.totalQuantity || 0),
      totalRevenue: parseFloat(p.dataValues.totalRevenue || 0),
    })),
  };
};

// POST /api/ai/text
const generateText = async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt es requerido' });
    const result = await model.generateContent(prompt);
    res.json({ response: result.response.text() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/ai/json
const generateJson = async (req, res) => {
  try {
    const { prompt } = req.body;
    if (!prompt) return res.status(400).json({ error: 'prompt es requerido' });
    const result = await jsonModel.generateContent(prompt);
    res.json({ response: JSON.parse(result.response.text()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/ai/chat
const chat = async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    if (!message) return res.status(400).json({ error: 'message es requerido' });

    const chatSession = model.startChat({
      systemInstruction: {
        parts: [{ text: 'Eres un asistente útil y conciso.' }],
      },
      history: history.map((msg) => ({
        role: msg.role,
        parts: [{ text: msg.content }],
      })),
    });

    const result = await chatSession.sendMessage(message);
    res.json({ response: result.response.text() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/ai/chat-inventario
const chatInventario = async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    if (!message) return res.status(400).json({ error: 'message es requerido' });

    // 1. Obtener KPIs directo desde los modelos
    const kpis = await fetchKpis();

    // 2. System prompt con contexto real
    const systemPrompt = `
      Eres un asistente de negocio experto en inventario y ventas de materiales de decoración.
      Tienes acceso a los datos actuales del sistema. Responde siempre en español, de forma clara y concisa.
      Si el usuario pregunta algo que no está en los datos, indícalo amablemente.

      === DATOS ACTUALES DEL SISTEMA ===
      ${JSON.stringify(kpis, null, 2)}
      =================================
    `;

    // 3. Chat con contexto
    const chatSession = model.startChat({
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      history: history.map((msg) => ({
        role: msg.role,
        parts: [{ text: msg.content }],
      })),
    });

    const result = await chatSession.sendMessage(message);
    res.json({ response: result.response.text() });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// POST /api/ai/analyze-image
const analyzeImage = async (req, res) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', category, warehouseName = 'central' } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ error: 'imageBase64 es requerido' });
    }

    // 1. Modelo con soporte de visión (mismo que ya funciona en el chat del sistema)
    const visionModel = genAI.getGenerativeModel({ model: 'gemini-3.1-flash-lite' });

    // 2. Prompt especializado para estimación de m² con detalle por superficie
    const prompt = `Eres un experto en construcción y materiales de decoración. Analiza esta imagen de una superficie/habitación/pared.
Tu tarea es estimar las dimensiones y área de cada superficie visible que podría necesitar revestimiento, pintura o tratamiento.

Considera:
- Alturas típicas de paredes interiores: 2.5 a 3 metros
- Descuenta puertas (aprox 1.9m x 0.9m = 1.7m²) y ventanas visibles al estimar cada superficie
- Usa perspectiva y proporciones para estimar dimensiones lo más precisamente posible
- Si es una habitación, analiza cada pared por separado

Responde ÚNICAMENTE con este JSON (sin texto adicional, sin markdown):
{
  "estimatedM2": <número decimal — suma total de todas las superficies>,
  "confidence": "<alta|media|baja>",
  "description": "<descripción breve en español de lo que ves, máximo 2 oraciones>",
  "surfaces": [
    {
      "name": "<nombre de la superficie, ej: Pared frontal>",
      "widthM": <ancho estimado en metros, número decimal>,
      "heightM": <alto estimado en metros, número decimal>,
      "m2": <área neta de esta superficie en m², número decimal>
    }
  ]
}`;

    // 3. Llamar a Gemini Vision
    const visionResult = await visionModel.generateContent([
      prompt,
      {
        inlineData: {
          mimeType,
          data: imageBase64,
        },
      },
    ]);

    let geminiResponse;
    try {
      const rawText = visionResult.response.text().trim();
      // Limpiar posible markdown ```json ... ```
      const cleanText = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
      geminiResponse = JSON.parse(cleanText);
    } catch {
      return res.status(500).json({ error: 'Gemini no devolvió JSON válido', raw: visionResult.response.text() });
    }

    const estimatedM2 = parseFloat(geminiResponse.estimatedM2) || 0;

    // 4. Buscar productos con yieldM2 > 0 (filtrando por categoría si se especifica)
    const where = { yieldM2: { [require('sequelize').Op.gt]: 0 } };
    if (category && ['machiato', 'ecopaper', 'practstone'].includes(category)) {
      where.category = category;
    }

    const products = await Product.findAll({
      where,
      include: [
        {
          model: ProductStock,
          as: 'stock',
          where: { warehouseName },
          required: false,
        },
      ],
    });

    // 5. Calcular cantidades sugeridas por producto
    const suggestions = products.map((product) => {
      const yieldM2    = parseFloat(product.yieldM2) || 1;
      const containerL = parseFloat(product.containerLiters) || 1;
      const price      = parseFloat(product.price) || 0;

      // Unidades (litros, kilos, etc.) necesarias
      const estimatedUnits = Math.ceil(estimatedM2 / yieldM2);

      // Envases (bidones, baldes, etc.)
      const estimatedContainers = product.containerLiters
        ? Math.ceil(estimatedUnits / containerL)
        : estimatedUnits;

      const estimatedCost = estimatedUnits * price;

      // Stock disponible en el almacén seleccionado
      const stockEntry = product.stock?.find((s) => s.warehouseName === warehouseName);
      const availableStock = stockEntry
        ? parseFloat(stockEntry.quantity) - parseFloat(stockEntry.reservedQuantity)
        : 0;

      return {
        product: {
          id:          product.id,
          code:        product.code,
          name:        product.name,
          category:    product.category,
          unit:        product.unit,
          price:       price,
          yieldM2:     yieldM2,
          containerLiters: product.containerLiters ? parseFloat(product.containerLiters) : null,
        },
        estimatedUnits,
        estimatedContainers,
        estimatedCost,
        warehouseName,
        availableStock,
        hasStock: availableStock >= estimatedUnits,
      };
    });

    return res.json({
      estimatedM2,
      confidence:  geminiResponse.confidence  || 'media',
      description: geminiResponse.description || '',
      surfaces:    geminiResponse.surfaces    || [],
      suggestions,
    });

  } catch (err) {
    console.error('analyzeImage error:', err);
    return res.status(500).json({ error: err.message });
  }
};

module.exports = { generateText, generateJson, chat, chatInventario, analyzeImage };
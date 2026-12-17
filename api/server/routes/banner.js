const express = require('express');
const { logger } = require('@librechat/data-schemas');
const { createPopupHandlers } = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const optionalJwtAuth = require('~/server/middleware/optionalJwtAuth');
const { getBanner, getActivePopup, popupExists, dismissPopupForUser } = require('~/models');

const router = express.Router();
const popup = createPopupHandlers({ getActivePopup, popupExists, dismissPopupForUser });

router.get('/popup', requireJwtAuth, popup.get);
router.post('/popup/:bannerId/dismiss', requireJwtAuth, popup.dismiss);

router.get('/', optionalJwtAuth, async (req, res) => {
  try {
    res.status(200).send(await getBanner(req.user));
  } catch (error) {
    logger.error('[getBanner] Error getting banner', error);
    res.status(500).json({ message: 'Error getting banner' });
  }
});

module.exports = router;

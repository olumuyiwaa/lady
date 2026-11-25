const express = require('express');
const controller = require('./dispatch.controller');
const { authenticate, requireRole } = require('../../middleware/authenticate');
const { scopeToBusiness } = require('../../middleware/scopeToBusiness');

const router = express.Router();

router.use(authenticate, scopeToBusiness);

router.get('/', controller.list);
// Ranked cleaner suggestions. Manual assignment (POST / with an explicit
// cleanerId) is always available too.
router.get('/suggest', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.suggestCleaners);
// Basic route/travel-time awareness for one cleaner's day.
router.get('/route/:cleanerId', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.getCleanerDayRoute);
// Live map: cleaner positions + jobs around now. Registered before '/:id'.
// Day planner: propose (GET) and apply (POST) a low-driving assignment of the day's open jobs.
router.get('/plan', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.plan);
router.post('/plan/apply', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.applyPlan);
router.get('/live', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.live);
router.post('/', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.createAssignment);
router.get('/:id', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.getAssignment);
router.delete('/:id', requireRole('BUSINESS_OWNER', 'BUSINESS_MANAGER'), controller.removeAssignment);

module.exports = router;

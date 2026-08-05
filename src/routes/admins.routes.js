const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const ctrl = require('../controllers/admins.controller');

const router = express.Router();

router.post('/set-password', ctrl.setPassword);

router.use(authenticate, authorize('SUPER_ADMIN'));

router.get('/', ctrl.list);
router.get('/export', ctrl.exportAdmins);
router.post('/', ctrl.create);
router.patch('/:id', ctrl.update);
router.delete('/:id', ctrl.remove);

module.exports = router;

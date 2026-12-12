import { Router } from 'express';
import { requireAdmin } from '../middleware/auth.js';
import authRoutes from './auth.js';
import publicRoutes from './public.js';
import cartRoutes from './cart.js';
import meRoutes from './me.js';
import reviewRoutes from './reviews.js';
import adminUsers from './admin/users.js';
import adminCategories from './admin/categories.js';
import adminProducts from './admin/products.js';
import adminOrders from './admin/orders.js';
import adminSales from './admin/sales.js';
import adminPurchases from './admin/purchases.js';
import adminReports from './admin/reports.js';
import adminMisc from './admin/misc.js';
import adminReviews from './admin/reviews.js';
import { returnsRouter as adminReturns, damagedRouter as adminDamaged } from './admin/returns.js';

const api = Router();

// Customer app (no login needed unless stated)
api.use('/auth', authRoutes);
api.use('/cart', cartRoutes);
api.use('/me', meRoutes);
api.use('/reviews', reviewRoutes);
api.use('/', publicRoutes);

// Admin dashboard (admin token required)
const admin = Router();
admin.use(requireAdmin);
admin.use('/users', adminUsers);
admin.use('/categories', adminCategories);
admin.use('/products', adminProducts);
admin.use('/order-requests', adminOrders);
admin.use('/sales', adminSales);
admin.use('/purchases', adminPurchases);
admin.use('/reports', adminReports);
admin.use('/reviews', adminReviews);
admin.use('/returns', adminReturns);
admin.use('/damaged', adminDamaged);
admin.use('/', adminMisc);
api.use('/admin', admin);

export default api;

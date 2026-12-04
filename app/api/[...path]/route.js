import { dispatch } from '../../../src/server/routes.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(req, ctx) {
  return dispatch(req, ctx);
}
export async function POST(req, ctx) {
  return dispatch(req, ctx);
}
export async function PUT(req, ctx) {
  return dispatch(req, ctx);
}
export async function DELETE(req, ctx) {
  return dispatch(req, ctx);
}
export async function PATCH(req, ctx) {
  return dispatch(req, ctx);
}

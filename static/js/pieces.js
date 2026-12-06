/**
 * Studio-grade cburnett SVG chess piece URLs served locally from /pieces/cburnett/.
 */

export function getPieceUrl(color, type) {
  if (!color || !type) return '';
  return `/pieces/cburnett/${color}${type.toUpperCase()}.svg`;
}

export function getPieceGlyph(type, color = 'w') {
  const map = {
    w: { k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙' },
    b: { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' },
  };
  return map[color]?.[type.toLowerCase()] || '';
}

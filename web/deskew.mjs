// PDF coordinates increase upward. A positive angle in the UI is clockwise.
export function deskewMatrix([left, bottom, right, top], angle) {
  const radians = -angle * Math.PI / 180;
  const a = Math.cos(radians);
  const b = Math.sin(radians);
  const x = (left + right) / 2;
  const y = (bottom + top) / 2;
  return [a, b, -b, a, x - a * x + b * y, y - b * x - a * y];
}

export function transformDeskew(element, angle) {
  element.style.transform = angle ? `rotate(${angle}deg)` : '';
}

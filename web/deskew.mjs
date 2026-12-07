export function deskewScale(width, height, angle) {
  const radians = angle * Math.PI / 180;
  const cosine = Math.abs(Math.cos(radians));
  const sine = Math.abs(Math.sin(radians));
  return Math.min(1, width / (width * cosine + height * sine), height / (height * cosine + width * sine));
}

// PDF coordinates increase upward. A positive angle in the UI is clockwise.
export function deskewMatrix([left, bottom, right, top], angle) {
  const scale = deskewScale(right - left, top - bottom, angle);
  const radians = -angle * Math.PI / 180;
  const a = scale * Math.cos(radians);
  const b = scale * Math.sin(radians);
  const x = (left + right) / 2;
  const y = (bottom + top) / 2;
  return [a, b, -b, a, x - a * x + b * y, y - b * x - a * y];
}

export function transformDeskew(element, width, height, angle) {
  element.style.transform = angle ? `rotate(${angle}deg) scale(${deskewScale(width, height, angle)})` : '';
}

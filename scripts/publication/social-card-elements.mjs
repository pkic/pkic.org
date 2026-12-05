/** The element shorthand and brand stripe shared by every social card layout. */
export const box = (style, ...children) => ({ type: "div", props: { style: { display: "flex", ...style }, children } });
export const text = (value, style, id) => ({
  type: "div",
  props: { id, style: { display: "block", ...style }, children: value },
});
export const image = (src, style) => ({ type: "img", props: { src, style } });
export const rainbow = "linear-gradient(90deg, #198754, #20c997, #0d6efd, #ffc107, #fd7e14, #dc3545)";

export function target() {}
export function caller(x: { target(): void }) {
	x.target();
}

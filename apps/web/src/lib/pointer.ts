/** Focusing a field on a touch device opens the on-screen keyboard, which can hide a dialog's footer. */
export const canAutoFocusField = () => !window.matchMedia("(pointer: coarse)").matches;

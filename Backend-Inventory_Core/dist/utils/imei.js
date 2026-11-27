"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isValidImei15 = isValidImei15;
function isValidImei15(raw) {
    const cleaned = raw.trim();
    if (!/^\d{15}$/.test(cleaned))
        return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
        let digit = Number(cleaned[i]);
        if (i % 2 === 1) {
            digit *= 2;
            if (digit > 9)
                digit -= 9;
        }
        sum += digit;
    }
    return sum % 10 === 0;
}

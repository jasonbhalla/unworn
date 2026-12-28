/**
 * Quantiles of the chi-square distribution, for gating residuals.
 */

/**
 * Quantile of the standard normal distribution: the z with Φ(z) = p.
 * Rational approximation by P. J. Acklam, relative error below 1.2e-9.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    if (p === 0) return -Infinity;
    if (p === 1) return Infinity;
    return NaN;
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p > 1 - low) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return (
      -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

/**
 * The value that a chi-square variable with `dof` degrees of freedom stays
 * below with probability `p`. Exact for one and two degrees of freedom; the
 * Wilson–Hilferty cube-root approximation above that (within 0.6 % for
 * p between 0.9 and 0.999).
 */
export function chiSquareQuantile(p: number, dof: number): number {
  if (dof <= 0) return 0;
  if (dof === 1) {
    const z = normalQuantile(0.5 * (1 + p));
    return z * z;
  }
  if (dof === 2) return -2 * Math.log(1 - p);
  const z = normalQuantile(p);
  const k = 2 / (9 * dof);
  const cube = 1 - k + z * Math.sqrt(k);
  return dof * cube * cube * cube;
}

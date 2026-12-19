// Case 5 — coupon double-redeem can make balance jump without single-use mark.
module walletVulnerable {
  var balance: int
  var couponAvailable: bool
  var couponUsed: bool

  action init = all {
    balance' = 0,
    couponAvailable' = true,
    couponUsed' = false,
  }

  action redeem = all {
    couponAvailable,
    // BUG: missing !couponUsed guard and couponUsed' = true
    balance' = balance + 10,
    couponAvailable' = couponAvailable,
    couponUsed' = couponUsed,
  }

  action spend = all {
    balance >= 5,
    balance' = balance - 5,
    couponAvailable' = couponAvailable,
    couponUsed' = couponUsed,
  }

  action stutter = all {
    balance' = balance,
    couponAvailable' = couponAvailable,
    couponUsed' = couponUsed,
  }

  action step = any { redeem, spend, stutter }

  val NonNeg = balance >= 0
  // Single-use: redeem at most once — expressed as used flag once redeemed.
  // For the vulnerable model we check that balance never exceeds 10 from one coupon.
  val SingleCouponValue = balance <= 10
}

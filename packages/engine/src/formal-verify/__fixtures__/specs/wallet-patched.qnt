module walletPatched {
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
    not(couponUsed),
    balance' = balance + 10,
    couponAvailable' = false,
    couponUsed' = true,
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
  val SingleCouponValue = balance <= 10
}
